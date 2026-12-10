#!/usr/bin/env bash
# 一键清空存量任务数据（本地 + 云端神兵文档），用于"推倒重来"式重置。
# 行为：
#   ① 整个 data/ 目录先备份为 data-backup-<时间戳>/（防手滑）
#   ② 本地：清空 task-store / task-archive / ops-pending / sync-state（保留 auth 登录、config 设置、seen-eml 指纹、backups）
#   ③ 云端：用 padb-tools 把三个神兵文档重置为初始空 JSON（ops / task-store / archive）
# 用法：先停掉平台服务（node server.js / 容器），在仓库根目录执行：
#   bash cloud/reset-all.sh
# 可选参数：bash cloud/reset-all.sh --keep-seen=false   # 连邮件指纹一起清（收件箱会重新捕获已导出过的 .eml）
set -euo pipefail

KEEP_SEEN=true
for a in "$@"; do
  case "$a" in
    --keep-seen=false) KEEP_SEEN=false ;;
  esac
done

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
DATA="$ROOT/data"
NOW="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
STAMP="$(date +%Y%m%d-%H%M%S)"

echo "== 0) 备份整个 data/ =="
cp -r "$DATA" "$DATA-backup-$STAMP"
echo "   已备份到 data-backup-$STAMP"

echo "== 1) 重置本地文件 =="
cat > "$DATA/task-store.json" <<EOF
{ "version": 1, "updatedAt": "$NOW", "consumedOps": [], "processedEmails": [], "tasks": [] }
EOF
cat > "$DATA/task-archive.json" <<EOF
{ "version": 1, "updatedAt": "$NOW", "tasks": [] }
EOF
cat > "$DATA/ops-pending.json" <<'EOF'
{ "ops": [] }
EOF
cat > "$DATA/sync-state.json" <<'EOF'
{ "pushedOps": [], "replayedOps": [], "lastPushAt": "", "lastPullAt": "" }
EOF
if [ "$KEEP_SEEN" = false ]; then
  rm -f "$DATA/seen-eml.json"
  echo "   seen-eml.json 已清除（监听目录里的 .eml 会被重新捕获进收件箱）"
else
  echo "   seen-eml.json 保留（已导出过的邮件不会重复进收件箱；重新导出同封邮件也只会跳过）"
fi
echo "   task-store / task-archive / ops-pending / sync-state 已清空（auth/config/backups 未动）"

echo "== 2) 读取神兵文档 ID（来自 data/config.json）=="
eval "$(python3 - <<'PY'
import json
c = json.load(open("data/config.json", encoding="utf-8"))
p = c["sync"]["padb"]
def q(v): return "'" + str(v or "").replace("'", "'\\''") + "'"
print(f'TOOL={q(p.get("tool",""))}')
print(f'OPS_ID={q(p.get("opsDocId",""))}')
print(f'STORE_ID={q(p.get("storeDocId",""))}')
print(f'ARCH_ID={q(p.get("archiveDocId",""))}')
PY
)"

echo "== 3) 重置云端三个神兵文档 =="
mkdir -p /tmp/wb-reset
echo '{ "version": 1, "from": "local", "ops": [] }' > /tmp/wb-reset/ops.json
echo "{ \"version\": 1, \"updatedAt\": \"$NOW\", \"consumedOps\": [], \"processedEmails\": [], \"tasks\": [] }" > /tmp/wb-reset/store.json
echo "{ \"version\": 1, \"updatedAt\": \"$NOW\", \"tasks\": [] }" > /tmp/wb-reset/archive.json

if [ -n "$OPS_ID" ]; then
  "$TOOL" wizard-doc save-doc "$OPS_ID" /tmp/wb-reset/ops.json > /dev/null && echo "   ops 文档已重置（$OPS_ID）"
else
  echo "   ⚠ 未配置 opsDocId，跳过"
fi
if [ -n "$STORE_ID" ]; then
  "$TOOL" wizard-doc save-doc "$STORE_ID" /tmp/wb-reset/store.json > /dev/null && echo "   主库文档已重置（$STORE_ID）"
else
  echo "   ⚠ 未配置 storeDocId，跳过"
fi
if [ -n "$ARCH_ID" ]; then
  "$TOOL" wizard-doc save-doc "$ARCH_ID" /tmp/wb-reset/archive.json > /dev/null && echo "   归档文档已重置（$ARCH_ID）"
else
  echo "   ⚠ 未配置 archiveDocId，跳过"
fi

echo ""
echo "== 重置完成 =="
echo "下一步："
echo "  1. 启动平台（node server.js 或重启容器）"
echo "  2. 「任务导入」逐封投递真实邮件 → 确认卡核对（主题关键词会自动生成）→ 入库"
echo "  3. 点「⇅ 同步」push → 云端触发一轮 Agent → 再点同步 pull 对账"
