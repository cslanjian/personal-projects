# 任务书：drive-sync-mcp（给公司内网 OpenCode 执行）

> 把本文件全文作为提示词发给公司内网的 OpenCode 即可。

## 背景

本地有一个任务管理平台（本地 Node 服务，数据契约只依赖两个目录）：

- `sync-out/ops.json` —— 本地指令包，需要**上传**到公司网盘（网页版，类似飞书）的「个人任务管理/ops.json」
- `sync-in/task-store.json` —— 云端主库，需要从网盘「个人任务管理/task-store.json」**下载**到本地

网盘没有开放 API，只能用浏览器操作。我已在一个 Chrome 会话中登录网盘。请为 OpenCode 编写一个 MCP 服务来完成两个文件的搬运。

## 技术要求

1. **Node.js 实现 MCP server（stdio 模式）**，遵循 Model Context Protocol 规范；单目录交付，可直接 `node server.js` 运行
2. **浏览器控制方式**：通过 CDP 连接本机已运行的 Chrome（`--remote-debugging-port=9222 --user-data-dir=<专用profile>` 启动，我登录网盘后保持该 Chrome 常开）；不要新建空白浏览器会话、不要处理登录流程
3. **MCP 工具（4 个）**：
   - `drive_status()`：返回 CDP 连接状态、当前网盘标签页标题/URL，用于自检
   - `drive_ensure_dir({remoteDir})`：在网盘上确认目录存在，不存在则创建（平台不支持创建则改为报错提示）
   - `drive_upload({localPath, remoteDir, remoteName})`：把本地文件上传到网盘目录下并命名；目标已存在同名文件时先删除旧文件或选择覆盖；上传后校验文件列表中出现该文件
   - `drive_download({remoteDir, remoteName, localPath})`：把网盘文件下载到本地路径；完成后校验本地文件存在且（若为 .json）JSON.parse 通过
4. **操作细节要求**：
   - 优先复用已打开的网盘标签页，没有则新开 `config.driveUrl`
   - 导航到 `remoteDir` 目录后再操作；每次操作前等待元素就绪（禁止以固定 sleep 为主要等待手段）
   - 上传：向页面 `input[type=file]` 注入文件；下载：点击下载按钮并监控下载完成（轮询默认下载目录中的新文件，`downloadDir` 可配置）
   - 每个动作失败自动重试 2 次；最终失败抛出带步骤名的错误（如 `upload: 未找到上传按钮`）
   - 页面可能弹出的确认框（覆盖确认等）要处理
5. **配置文件 `config.json`**（与 server.js 同目录）：`driveUrl`、`remoteDir`（默认 `个人任务管理`）、`cdpPort`（默认 9222）、`downloadDir`
6. **验收测试**（写完必须自测并汇报）：准备两个样例 JSON（内容不同的 a.json / b.json），执行 上传 a → 下载 → 内容一致 → 再上传 b → 下载 → 内容一致，输出每步结果
7. **交付物**（目录 `~/mcp/drive-sync-mcp/`）：
   - `server.js`、`package.json`（依赖尽量少，CDP 用 chrome-remote-interface 或原生 WebSocket 均可）
   - `config.json`（我稍后填 driveUrl）
   - `README.md`：如何启动 Chrome（含命令）、如何在 OpenCode 中注册该 MCP（mcp 配置片段）、工具清单与参数说明
   - 启动与测试的执行记录

## 边界

- 不要实现网盘的文件编辑/预览能力，只做上传/下载/目录确认
- 不要在代码中保存任何账号凭据；登录态完全依赖 Chrome profile
- 若页面结构与预期差异大（找不到上传入口等），停下来向用户描述你看到的页面（可截图），等待确认后再继续，不要盲目尝试
