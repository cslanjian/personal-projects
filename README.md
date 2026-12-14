# 📥 个人任务管理（公司版）

邮件驱动的个人任务跟进平台：邮件摄入 → AI 分析 → 任务跟进项（类别/详情/起止时间/执行人/提出方/优先级/长短/子任务）→ 跟进时间线 → 进度推进到 100%。

> 分支说明：`home` = 家庭个人版（存量）；`master` = 本公司版本。两者历史独立。
> 零 npm 依赖，Node 22+ 直接运行；数据契约见文末「云端协议」。

## 架构（两文件两写者）

```
本地平台（本仓库）                         云端 Agent（公司沙箱，定时）
├─ 摄入：粘贴 / .eml 拖拽 / 监听目录      ├─ 消费 ops.json 指令 → 合入主库
│  → LLM 分析 → 确认卡 → 入库(指令流)     ├─ 当日邮件 × 主库任务 → 匹配
├─ 指令流 ops → MCP → 网盘 ops.json  ──▶ │  → 固定 skill 分析 → 直接更新主库
├─ 镜像渲染：仪表盘 / 任务跟进项          └─ 主库写回 task-store.json
└─ 拉取主库（自动备份）◀── MCP ── task-store.json
```

- **主库 `task-store.json` 唯一权威在云端**，本地只是镜像（可随时重建）
- **`ops.json` 指令流本地独占追加**，云端按 op.id 幂等消费
- **传输层可插拔**（⚙️ 设置中选择）：
  - `padb`（生产）：调用公司现成的 **padb-tools CLI**（神兵文档）——指令包与主库各承载为一个文档（`任务管理-ops` / `任务管理-task-store`），配置 CLI 路径 + 知识库 ID 即可；指令包文档 ID 留空时首次推送自动创建
  - `folders`（测试降级）：本地两个目录 `sync-out` / `sync-in` 模拟云端（原 MCP 方案的接口面不变）

## 运行（Mac / 办公机）

```bash
node server.js          # 默认 http://localhost:4173
PORT=5000 node server.js
HOST=127.0.0.1 node server.js   # 仅本机访问（网络层绑定 + 应用层拒绝）
```

首次启动：登录配置同 home 版（`REQUIRE_LOGIN=1` 首启锁定，初始账号 `lanjian`，初始密码打印在日志/`data/auth.json`）。

## udocker 容器化部署（公司电脑 · 全容器方案，已验证）

镜像无状态：任务数据/配置在 `data` 卷，padb-tools 以挂载方式注入容器内。

```bash
udocker create --name wb <镜像名>

nohup udocker run \
  --env PORT=4174 \
  -v /adhome/lanjian/projects/data:/app/data \
  -v /adhome/lanjian/.npm-global/lib/node_modules/@padb:/opt/padb \
  -v /adhome/lanjian/.ai:/root/.ai \
  wb > ~/wb-run.log 2>&1 &

# ⚙️ 设置：传输方式 = padb-tools CLI
#    padb.tool = /opt/padb/ai-tools/dist/cli/index.js（容器内路径，纯 JS 自动以 node 调起）
#    project / 三个文档 ID / 存储格式(代码围栏) 照常填写 → 保存
```

注意：
- `.ai` 挂载为读写：容器内 CLI 可自行刷新鉴权 token；宿主机跑一次 padb 命令刷新后容器内同样可见
- 个别命令若触发浏览器流程（playwright）在容器内会失败——此时在宿主机手动跑一次该命令即可，或回退 folders+桥接模式（wb-sync-host.sh）
- 重建容器（udocker rm/create）时保留 run 命令里的三个 `-v` 挂载与 `--env`

## 配置（页面右上角 ⚙️ 或 data/config.json）

| 配置 | 说明 |
|---|---|
| llm.baseUrl / model / apiKey | OpenAI 兼容接口；未配置时摄入走启发式草案（关键字判优先级，字段手动确认） |
| watchDirs | 邮件导出目录（最多 4 个），出现 .eml 自动捕获进收件箱（md5 去重） |
| sync.outDir / inDir | 指令包输出目录 / 云端主库下载目录（MCP 搬运） |

## 云端协议（Agent skill 需实现）

**读 `ops.json`**：`{version, from:"local", ops:[{id, ts, type, payload, source}]}`，按 `op.id` 幂等消费。
指令类型：`create`（新建，**payload.id 与本地一致**）/ `followup`（追加跟进：summary、progressTo、subtaskDone）/ `patch`（手动字段修订）/ `delete`（删除任务，主库或归档库）。
合并规则：**本地手动编辑的结构化字段优先**，云端不得覆盖；云端只追加跟进时间线与进度；冲突按时间戳后写生效。

**写 `task-store.json`**：每次写入前保留 `.bak`；结构：

```json
{
  "version": 1,
  "updatedAt": "ISO时间",
  "consumedOps": ["op-..."],
  "tasks": [{
    "id": "t-xxx", "name": "...", "category": "...", "detail": "...",
    "startDate": "YYYY-MM-DD", "dueDate": "YYYY-MM-DD（完成与反馈共用此期限）",
    "executor": "我", "proposer": "张三", "proposerEmail": "...",
    "priority": "紧急|高|中|低", "term": "短期|长期", "status": "进行中|已完成|搁置",
    "progress": 45,
    "subtasks": [{ "id": "s-xxx", "title": "初稿整理", "eta": "YYYY-MM-DD", "done": false }],
    "followups": [{ "id": "f-xxx", "ts": "ISO", "source": {"kind":"email|manual|agent", "from":"", "subject":""},
                    "summary": "...", "progressFrom": 30, "progressTo": 45 }],
    "createdAt": "ISO"
  }]
}
```

## 数据与备份

- 本地：`data/task-store.json`（镜像）、`data/ops-pending.json`、`data/backups/`（拉取云端前自动备份，保留 20 份）
- 建议本地定时备份 `data/` 全目录（云端平台数据丢失时的最后防线）

## 接口速览

| 接口 | 说明 |
|---|---|
| POST /api/ingest | `{text}` 或 `{emlBase64}` → 解析 + AI 分析 → 草案（不入库） |
| POST /api/ingest/confirm | 确认卡入库：`{matchTaskId?, fields, meta}` |
| POST /api/ops | 手动指令 `{type, payload}` |
| GET /api/ingest/queue · /take | 收件箱队列 |
| POST /api/sync/push · /pull | 推指令包 / 拉云端主库 |
| GET·PUT /api/config | LLM / 监听目录 / 同步目录 |
