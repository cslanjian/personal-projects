# 工作任务看板 & 个人项目集 · 系统运维手册

> 本手册覆盖同一代码库的两个版本，**按分支区分**：
> - **master = 公司版「工作任务看板 WorkBoard」**：邮件驱动、AI 分析、云端 Agent 自动跟进
> - **home = 家庭版「个人项目集」**：手动管理大事件（里程碑/子任务/打卡/时间线）
> 仓库：https://github.com/cslanjian/personal-projects ｜ 更新日期：2026-12-10

---

# 一、总体架构

## 1.1 公司版 WorkBoard（master 分支）

![公司版架构图](https://raw.githubusercontent.com/cslanjian/personal-projects/master/docs/architecture.png)

```
┌─────────────────────── 公司电脑（麒麟 · ARM64）────────────────────────┐
│                                                                       │
│  udocker 容器 wb（无状态镜像 myrepo/wb:arm64）                          │
│  ┌─────────────────────────────────────────────┐                      │
│  │  WorkBoard 平台 node server.js              │                      │
│  │  · 端口 127.0.0.1:4174（仅本机）             │                      │
│  │  · 摄入：粘贴 / .eml / 监听目录              │                      │
│  │  · LLM 分析（内网网关）+ 确认卡入库           │                      │
│  │  · 30 分钟自动同步（push+pull）              │                      │
│  └──────┬──────────────────────────────────────┘                      │
│   data 卷 │                    sync-out/in 卷（folders 传输时）           │
│  /app/data ◀─挂载─ /adhome/lanjian/projects/个人项目集/data              │
│                                                                       │
│  padb-tools（npm 包 + ~/.ai 鉴权，挂载进容器）── 神兵文档 CLI             │
└──────────────────────────────┬────────────────────────────────────────┘
                               │ save-doc / get-doc（md 格式页面）
┌──────────────────────────────▼────────────────────────────────────────┐
│  神兵文档（平安云文档）知识库 135210528 「个人任务管理/」                  │
│  ├─ 任务管理-ops        本地指令包（本地独占写，消费后裁剪≤200条）          │
│  ├─ 任务管理-task-store 活跃任务主库（云端Agent独占写）      ←权威数据源   │
│  └─ 任务管理-archive    已完成任务归档（不参与邮件匹配）                    │
└──────────────────────────────┬────────────────────────────────────────┘
                               │ 读取主库+邮件
┌──────────────────────────────▼────────────────────────────────────────┐
│  云端 Agent（公司大模型平台沙箱 · 每日定时）                              │
│  skill v2.1：消费指令 → 归档迁移 → 邮件预筛(K1-K5,零token)               │
│  → 深度分析(候选≤5封/批,置信度<0.6不应用) → 应用 → 写回 → 回读校验         │
└────────────────────────────────────────────────────────────────────────┘
```

**数据流闭环**：本地编辑 → 指令流（30 分钟内自动推送）→ 云端消费合入主库 → 每日邮件分析更新进度 → 本地拉取对账。

## 1.2 家庭版 个人项目集（home 分支）

```
┌─ NAS（群晖/威联通 Docker）──────────┐   ┌─ 公司电脑（udocker pp 容器）─┐
│ personal-projects:latest            │   │ 同代码，端口 4173           │
│ 端口 4173 · data 卷挂载              │   │ --restart unless-stopped   │
│ 用途：局域网看板                      │   └────────────────────────────┘
└─────────────────────────────────────┘
数据文件：data/data.json（单文件，任务+打卡）；登录 auth.json 同款机制
无云端 Agent、无指令流——纯手动管理，打卡/里程碑/时间线
```

## 1.3 两版本差异速览

| | 公司版（master） | 家庭版（home） |
|---|---|---|
| 数据文件 | task-store.json（活跃）+ task-archive.json（归档）+ ops-pending.json | data.json 单文件 |
| 权威数据源 | 云端神兵文档主库 | 本地 data.json |
| 云端交互 | 神兵三文档 + 云端 Agent 每日邮件分析 | 无 |
| 邮件能力 | .eml/粘贴/目录监听 → AI 分析 → 确认入库 | 无 |
| 同步 | ops 指令流（幂等/重放/裁剪） | 无 |

---

# 二、udocker 容器日常运维（重点：启动 / 停止 / 删除）

> udocker **没有 docker stop/start 命令**——"停止"= 找到进程并 kill；"启动"= 重新 `udocker run`。数据在挂载卷里，容器与进程的生死不影响数据。

## 2.1 查看现状（容器 / 端口 / 进程）

```bash
udocker ps                                   # 容器列表（含运行状态）
ss -lntp | grep -E ":4173|:4174"             # 端口占用 → 能看到 users:(("node",pid=xxxx,...))
ps aux | grep "[n]ode server.js"             # 容器内主进程在宿主机的视角
lsof -p <PID> 2>/dev/null | grep cwd         # 确认该进程的工作目录（区分哪个实例）
```

## 2.2 启动（后台常驻）

```bash
# 公司版（wb 容器 · 4174）
nohup udocker run \
  --env PORT=4174 --env HOST=127.0.0.1 \
  -v /adhome/lanjian/projects/个人项目集/data:/app/data \
  -v /adhome/lanjian/.npm-global/:/root/.npm-global/ \
  -v /adhome/lanjian/.ai:/root/.ai \
  -v /adhome/lanjian/.config/PAOffice/localCache/email:/adhome/lanjian/.config/PAOffice/localCache/email \
  -v /adhome/lanjian/.config/unity-happypa/localCache/email:/adhome/lanjian/.config/unity-happypa/localCache/email \
  wb >> /adhome/lanjian/projects/个人项目集/log/wb-run.log 2>&1 &

# 家庭版（pp 容器 · 4173）
nohup udocker run \
  --env PORT=4173 --env HOST=127.0.0.1 \
  -v /adhome/lanjian/projects/个人项目集/data:/app/data \
  pp >> /adhome/lanjian/projects/个人项目集/log/pp-run.log 2>&1 &
```

验证：`curl http://127.0.0.1:<port>/api/health` → `{"ok":true,...}`

## 2.3 停止（查进程 → kill → 确认端口释放）

```bash
# 方式一：按端口精确定位（推荐——直接命中目标服务的进程）
ss -lntp | grep :4174                        # 取 users:(("node",pid=XXXX)) 里的 pid
kill <PID>                                   # 温和终止；不退则 kill -9
ss -lntp | grep :4174                        # 再次执行确认已无输出（端口释放）

# 方式二：按 udocker 启动进程定位
pgrep -af "udocker run"                      # 列出所有 udocker run 实例
kill <udocker的PID>
```

> ⚠️ pgrep -f 的自匹配陷阱：不要用 `pgrep -f "udocker run" || 启动` 这种防重判断——pgrep 会匹配到包含同样字符串的外层 shell 自己（踩坑记录 #7），导致永远不启动。**防重请用 curl 健康检查**（见第五节自启动配置）。

## 2.4 删除容器 / 镜像

```bash
# 前提：进程已停（2.3），且确认数据在挂载卷里（/adhome/.../data 不在容器内部）
udocker ps -a                                # 确认容器名/ID
udocker rm wb                                # 删除容器（数据在宿主机卷，不受影响）
udocker rmi myrepo/wb:arm64                  # 删除镜像（可选）
```

> ⚠️ udocker 容器元数据可能损坏（KeyError: ''），`udocker rm` 失败时：手动删 `~/.udocker/containers/<容器ID>/` 后重试。

## 2.5 版本更新

```bash
# 1. 下载新离线包（Actions → Artifacts → offline-tarballs）→ 解压
gunzip personal-projects-arm64.tar.gz
# 2. 导入新镜像
udocker load -i personal-projects-arm64.tar
udocker images                               # 记下新镜像名（形如 myrepo/wb:arm64 或 <ID>:arm64）
# 3. 停旧进程（2.3）→ 删旧容器 → 重建
udocker rm wb && udocker create --name wb <新镜像名>
# 4. 重新启动（2.2 的 nohup 命令）——数据在挂载卷，自动延续
```

---

# 三、配置速查

## 3.1 环境变量（启动时指定）

| 变量 | 默认 | 说明 |
|---|---|---|
| PORT | 4173 | 服务端口（PRoot 共享网络栈=宿主机端口）|
| HOST | 0.0.0.0 | 设 `127.0.0.1` = 仅本机可访问（网络层绑定+应用层拒绝）|
| REQUIRE_LOGIN | 未设 | 设 1 则首次启动锁定强制登录（写入 auth.json 后不可改）|

## 3.2 data/ 文件清单（公司版；家庭版仅 data.json + auth.json）

| 文件 | 作用 |
|---|---|
| task-store.json | 活跃任务主库镜像 |
| task-archive.json | 已完成任务归档镜像 |
| ops-pending.json | 待推送指令流 |
| sync-state.json | 同步游标（pushedOps/replayedOps/时间戳）|
| config.json | LLM 网关、我的身份、监听目录、同步设置 |
| auth.json | 登录配置（登录开关锁定 + 密码哈希）|
| seen-eml.json | .eml 指纹（按内容 MD5，防重复捕获；与文件名无关）|
| backups/ | 拉取云端主库前的自动备份（20 份轮转）|
| ingest-queue/ + processed/ | 收件箱队列 |
| data-backup-*/ | reset-all.sh 的整目录备份 |

---


# 四、公司版专有 · 邮件摄入与云端 Agent（v2.1 · 低 token 两阶段）

> 本节全部内容仅公司版（master）适用；家庭版无云端交互。

## 4.0 邮件摄入三通道（→ AI 分析 → 确认卡入库）

- 粘贴正文（无主题时自动从正文推导任务名，跳过问候语行）
- .eml 导出文件（任务导入弹窗选择/拖拽；嵌套 multipart/base64/HTML 均可解析）
- 监听目录（最多 4 个；出现 .eml 自动捕获进收件箱；MD5 内容指纹去重；分析成功/忽略后源文件自动移入「已处理」子目录）

## 4.5 神兵三文档契约

- 内容均为 md 格式页面（创建时 --format markdown）、```json 围栏包裹；读取 get-doc --format content、写回 save-doc
- `task-store`：活跃任务（Agent 独占写）——**权威数据源**
- `archive`：已完成任务归档（不参与邮件匹配）
- `ops`：本地指令包（create/followup/patch/delete，按 op.id 幂等消费，裁剪≤200 条）
- 合并规则：本地人工修订字段（name/category/detail/executor/proposer/proposerEmail/startDate 等）云端不得覆盖；云端只追加跟进时间线与进度；冲突按时间戳后写生效

## 4.1 部署材料

- `cloud/agent-skill.md` → 平台 Workspace/Skills（每日同步与邮件分析技能）
- `cloud/cron-daily.md` → 定时任务提示词（第 1-8 步 + 漏斗统计要求）
- `cloud/reset-all.sh` → 一键清空存量（本地+云端，自动备份）
- `cloud/sim-agent.py` / `sim-cloud.py` → 模拟器（无云端时的闭环测试）
- `cloud/wb-sync-host.sh` → 宿主机桥接脚本（folders 模式时的同步搬运）

## 4.2 手动触发提示词（临时补跑用）

> 执行「个人任务管理 · 每日同步与邮件分析」技能一遍，步骤与红线以 agent-skill.md 为准，完成后用 5 行内摘要汇报。

## 4.3 每日定时

配置 `cron-daily.md` 的正式提示词（含八步：读校验/备份/幂等消费/归档迁移/零token预筛(K1-K5)/深度分析(≤5封批,置信度<0.6不应用)/应用写回回读校验/run-log漏斗统计）。时间不限（48h 窗口设计）。

## 4.4 每轮验收清单

- run-log 漏斗：全量 X → 预筛候选 Y（实测 198 封→15 封，7.6%）→ 深度分析 Z → 应用 W
- 催办类：只记跟进不改进度 ✅；低置信 → unmatched（reason=low-confidence）✅
- 无 ROLLBACK；归档迁移正常（完成 100% 的任务当轮移入归档）
- 本地 pull 后时间线出现「云端Agent」来源记录

---

# 五、自启动配置（XDG 桌面自启动 · 需图形登录）

> 关键点：① sleep 60 等网络挂载就绪；② **curl 健康检查防重**（绝不用 pgrep -f——会自匹配，踩坑 #7）；③ udocker 写完整路径；④ 生效条件=开机后图形登录。

## 5.1 家庭版（4173 · pp 容器）

```bash
mkdir -p ~/.config/autostart
cat > ~/.config/autostart/personal-projects.desktop <<'EOF'
[Desktop Entry]
Type=Application
Name=personal-projects
Comment=个人项目集自启动
Exec=/bin/bash -c 'sleep 60; if ! curl -s --max-time 2 http://127.0.0.1:4173/api/health >/dev/null 2>&1; then nohup <udocker完整路径> run --env PORT=4173 --env HOST=127.0.0.1 -v /adhome/lanjian/projects/个人项目集/data:/app/data pp >> /adhome/lanjian/projects/个人项目集/log/pp-run.log 2>&1 & fi'
X-GNOME-Autostart-enabled=true
EOF
```

## 5.2 公司版（4174 · wb 容器）

```bash
cat > ~/.config/autostart/workboard.desktop <<'EOF'
[Desktop Entry]
Type=Application
Name=workboard
Comment=工作任务看板自启动
Exec=/bin/bash -c 'sleep 60; if ! curl -s --max-time 2 http://127.0.0.1:4174/api/health >/dev/null 2>&1; then nohup <udocker完整路径> run --env PORT=4174 --env HOST=127.0.0.1 -v /adhome/lanjian/projects/个人项目集/data:/app/data -v /adhome/lanjian/.npm-global/:/root/.npm-global/ -v /adhome/lanjian/.ai:/root/.ai -v /adhome/lanjian/.config/PAOffice/localCache/email:/adhome/lanjian/.config/PAOffice/localCache/email -v /adhome/lanjian/.config/unity-happypa/localCache/email:/adhome/lanjian/.config/unity-happypa/localCache/email wb >> /adhome/lanjian/projects/个人项目集/log/wb-run.log 2>&1 & fi'
X-GNOME-Autostart-enabled=true
EOF
```

> 两套并存，各自用**自己的端口**做健康检查，互不干扰。`<udocker完整路径>` 用 `which udocker` 的输出替换。

---

# 六、故障排查手册

> 除「弹窗 confirm」「端口占用」等少数条目外，本表绝大多数场景来自公司版（家庭版仅涉及：版本确认/端口占用/数据恢复/打卡相关）。

| 症状 | 排查 | 处理 |
|---|---|---|
| 界面功能缺失/图标黑白 | F12 控制台看 `window.APP_VERSION` | 覆盖 `server.js+lib/+public/` 三部分（**不要单拷**，防版本混搭）→ 强刷 Ctrl+Shift+R |
| 同步后本地任务消失 | ① `grep -c replayedOps server.js` 确认重放机制在 ② `cat data/sync-state.json` 看 replayedOps | 云端主库有任务 → 点同步 pull 即回；重放失败的指令下次 pull 自动重试 |
| 重放跳过/失败 | 服务日志找 `[sync] 重放失败/跳过:` | 多为 lib/store.js 旧版缺函数 → 更新 lib/ |
| padb get/save-doc 失败 | 日志找 `[sync][padb] ... 失败:` + 完整 CLI 输出 | token 过期→宿主机跑一次 CLI 刷新；页面格式不对→确认 --format markdown；容器内 playwright 限制→该命令回宿主机执行 |
| get-doc 内容大括号丢失 | 对比 save 前后内容 | 确认页面是 **md 格式**（--format markdown 创建）；存储格式用「代码围栏」；get-doc 用 `--format content` |
| 已分析邮件又出现在收件箱 | seen-eml.json 是否被覆盖（整目录拷贝过 data/）| 点「忽略」（指纹永久跳过）或移走监听目录里的 .eml |
| 收件箱点击分析无反应 | `window.APP_VERSION` < .2 则是旧版崩溃 bug | 更新 public/ |
| 确认卡子任务看不见/空 | 旧 style.css（.f-row 泄漏）或旧 app.js | 更新 public/（.2+ 已修）|
| 端口被占用 | `ss -lntp \| grep :<port>` → 找 pid → 确认归属 | 换 PORT 或停占用者 |
| udocker rm 报 KeyError | 容器元数据损坏 | 删 `~/.udocker/containers/<id>/` 后重建 |
| 镜像/离线包未更新 | Actions 页看最新 run 是否绿 | push 自动触发；master/home 分支均有工作流 |
| git push 超时 | 网络间歇（多次实测） | 直接重试即可，本地 commit 安全 |
| 弹窗原生 confirm 粗暴 | 已换内置确认框（.3+）| 更新 public/ |

## 一键重置（数据紊乱时推倒重来）

```bash
# 停服务后执行；自动备份 data/ 为 data-backup-<时间戳>/
bash cloud/reset-all.sh                  # 本地四文件清空 + 云端三文档重置（保留auth/config/seen-eml）
bash cloud/reset-all.sh --keep-seen=false  # 连指纹一起清（收件箱重新捕获已导出的.eml）
```

## 数据恢复

- 单次 pull 前：`data/backups/task-store-*.json`（20 份轮转）
- 重置类操作：`data-backup-<时间戳>/` 整目录
- 网页侧：神兵 `task-store.bak.json`（Agent 写前备份）

---

# 七、日常使用节奏

**公司版**：
```
你      「任务导入」投递真实邮件 → 核对确认卡 → 入库；抽屉维护关键词/子任务
平台    每 30 分钟自动 push+pull（可关）；收件箱自动捕获监听目录的 .eml
云端    每日 Agent：消费指令 → 预筛全量邮件(零token) → 深度分析候选 → 更新主库
对账    偶尔点同步看时间线「云端Agent」记录；每轮 run-log 漏斗
```

**家庭版**：
```
你      「任务导入」投递邮件 / 记录大事件 → 里程碑/子任务/打卡/时间线 手动维护
平台    数据全在本地 data.json（NAS/公司电脑/Mac 三端各自独立实例）
```

> 本手册由 OpenCode 生成维护；结构变更时随代码同步更新（仓库根目录 OPERATIONS.md）。
