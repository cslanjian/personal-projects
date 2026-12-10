#!/usr/bin/env bash
# WorkBoard 容器部署 · 主机侧同步桥
# 场景：平台以容器运行（folders 传输模式），padb-tools 在宿主机上。
# 本脚本在宿主机执行，完成一轮完整同步：
#   平台push(指令包落sync-out) → padb上传ops → padb下载主库/归档 → 平台pull(采纳)
#
# 环境变量（建议写进一个 env 文件 source 进来，或直接改下面的默认值）：
#   WB_PLATFORM  平台地址（容器共享宿主机网络栈，localhost 即容器服务）默认 http://127.0.0.1:4174
#   WB_PADB      padb-tools 可执行文件路径（默认取 PATH 里的 padb-tools）
#   WB_OPS_ID    神兵「任务管理-ops」文档 ID
#   WB_STORE_ID  神兵「任务管理-task-store」文档 ID
#   WB_ARCH_ID   神兵「任务管理-archive」文档 ID
#   WB_OUT_DIR   宿主机的 sync-out 目录（= 容器内挂载的指令包输出目录）
#   WB_IN_DIR    宿主机的 sync-in 目录（= 容器内挂载的主库下载目录）
set -euo pipefail

PLATFORM="${WB_PLATFORM:-http://127.0.0.1:4174}"
PADB="${WB_PADB:-padb-tools}"
OPS_ID="${WB_OPS_ID:?需设置 WB_OPS_ID}"
STORE_ID="${WB_STORE_ID:?需设置 WB_STORE_ID}"
ARCH_ID="${WB_ARCH_ID:-}"
OUT_DIR="${WB_OUT_DIR:?需设置 WB_OUT_DIR（宿主机 sync-out 目录）}"
IN_DIR="${WB_IN_DIR:?需设置 WB_IN_DIR（宿主机 sync-in 目录）}"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

echo "[1/5] 平台 push（指令包写入 $OUT_DIR/ops.json）"
curl -sf -X POST "$PLATFORM/api/sync/push" >/dev/null || { echo "平台 push 失败"; exit 1; }
[ -f "$OUT_DIR/ops.json" ] || { echo "未生成 ops.json（检查容器内传输方式是否为 folders）"; exit 1; }

echo "[2/5] padb 上传指令包 → 神兵 ops 文档"
"$PADB" wizard-doc save-doc "$OPS_ID" "$OUT_DIR/ops.json" >/dev/null

echo "[3/5] padb 下载主库/归档"
"$PADB" wizard-doc get-doc "$STORE_ID" > "$TMP/store.raw"
if [ -n "$ARCH_ID" ]; then
  "$PADB" wizard-doc get-doc "$ARCH_ID" > "$TMP/archive.raw" || true
fi

echo "[4/5] 提取 JSON 写入 $IN_DIR"
extract() { # 从 get-doc 输出中提取 ```json 围栏内容（无围栏则原样，由平台侧校验兜底）
  python3 - "$1" "$2" <<'PY'
import sys, re, pathlib
raw = pathlib.Path(sys.argv[1]).read_text(encoding="utf-8")
m = re.search(r"```json\s*([\s\S]*?)```", raw)
body = (m.group(1) if m else raw).strip()
if not body:
    sys.exit("空内容")
pathlib.Path(sys.argv[2]).write_text(body, encoding="utf-8")
PY
}
extract "$TMP/store.raw" "$IN_DIR/task-store.json"
if [ -s "$TMP/archive.raw" ]; then
  extract "$TMP/archive.raw" "$IN_DIR/task-archive.json" 2>/dev/null || true
fi

echo "[5/5] 平台 pull（采纳云端主库/归档）"
curl -sf -X POST "$PLATFORM/api/sync/pull" >/dev/null || { echo "平台 pull 失败"; exit 1; }

echo "同步完成 $(date '+%F %T')"
