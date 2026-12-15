#!/usr/bin/env node
/**
 * 个人任务管理（公司版）—— 邮件驱动的任务跟进平台 · 本地端
 * 架构：本地 = 摄入 + 指令流 + 主库镜像；云端 Agent = 主库权威持有者
 * 传输：sync-out（本地写）/ sync-in（云端写）两个目录，由网盘 MCP 搬运
 */
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { parseEml } = require("./lib/eml");
const store = require("./lib/store");
const llm = require("./lib/llm");
const auth = require("./lib/auth");

const PORT = process.env.PORT || 4173;
const HOST = (process.env.HOST || "").trim();
const RESTRICT_LOOPBACK = HOST !== "" && HOST !== "0.0.0.0" && HOST !== "::";

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, "public");
const DATA_DIR = path.join(ROOT, "data");
const CONFIG_FILE = path.join(DATA_DIR, "config.json");
const MIRROR = path.join(DATA_DIR, "task-store.json");
const ARCHIVE = path.join(DATA_DIR, "task-archive.json");
const PENDING = path.join(DATA_DIR, "ops-pending.json");
const STATE = path.join(DATA_DIR, "sync-state.json");
const BACKUP_DIR = path.join(DATA_DIR, "backups");
const QUEUE_DIR = path.join(DATA_DIR, "ingest-queue");

const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png",
};

/* ---------- 配置 ---------- */
let CONFIG = {
  llm: { baseUrl: "", apiKey: "", model: "", authMode: "auto" },
  me: { name: "", aliases: "", superior: "" },
  watchDirs: [],
  sync: {
    transport: "folders", // "padb" = 神兵文档 CLI（生产）；"folders" = 本地目录模拟（降级/测试）
    outDir: "",
    inDir: "",
    padb: { tool: "", project: "", opsDocId: "", storeDocId: "" },
  },
};
function ensureConfig() {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const c = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
      CONFIG = { ...CONFIG, ...c, llm: { ...CONFIG.llm, ...(c.llm || {}) }, me: { ...CONFIG.me, ...(c.me || {}) }, sync: { ...CONFIG.sync, ...(c.sync || {}), padb: { ...CONFIG.sync.padb, ...(c.sync && c.sync.padb || {}) } } };
      if (!["auto", "bearer", "raw"].includes(CONFIG.llm.authMode)) CONFIG.llm.authMode = "auto";
    } else {
      fs.writeFileSync(CONFIG_FILE, JSON.stringify(CONFIG, null, 2), "utf8");
    }
  } catch (e) {
    console.error("[config] 读取失败:", e.message);
  }
}
function saveConfig() {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(CONFIG, null, 2), "utf8");
}

/* ---------- 主库镜像 / 指令流 ---------- */
function ensureStore() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  fs.mkdirSync(QUEUE_DIR, { recursive: true });
  if (!fs.existsSync(MIRROR)) {
    store.save(MIRROR, store.emptyStore());
    console.log("[store] 已创建本地主库镜像 data/task-store.json");
  }
  if (!fs.existsSync(ARCHIVE)) {
    fs.writeFileSync(ARCHIVE, JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), tasks: [] }, null, 2), "utf8");
    console.log("[store] 已创建归档镜像 data/task-archive.json");
  }
  if (!fs.existsSync(PENDING)) fs.writeFileSync(PENDING, JSON.stringify({ ops: [] }, null, 2), "utf8");
  if (!fs.existsSync(STATE)) fs.writeFileSync(STATE, JSON.stringify({ pushedOps: [], lastPullAt: "", lastPushAt: "" }, null, 2), "utf8");
}
function readArchived() {
  return store.read(ARCHIVE) || { version: 1, updatedAt: "", tasks: [] };
}
/* 合并视图：活跃 + 归档（供 UI 渲染；按 id 查找也覆盖归档） */
function mergedStore() {
  const a = store.read(MIRROR) || store.emptyStore();
  const ar = readArchived();
  return { ...a, tasks: [...a.tasks, ...ar.tasks], archivedCount: ar.tasks.length };
}
function readPending() {
  try { return JSON.parse(fs.readFileSync(PENDING, "utf8")); } catch { return { ops: [] }; }
}
function writePending(list) {
  fs.writeFileSync(PENDING, JSON.stringify({ ops: list }, null, 2), "utf8");
}
function readState() {
  try { return JSON.parse(fs.readFileSync(STATE, "utf8")); } catch { return {}; }
}
function writeState(s) {
  fs.writeFileSync(STATE, JSON.stringify(s, null, 2), "utf8");
}

/* 本地立即应用一条指令：改镜像（活跃或归档）+ 追加到待推送指令流 */
function applyLocalOp(type, payload, source) {
  const active = store.read(MIRROR) || store.emptyStore();
  let target = active, inArchive = false;
  if (type !== "create" && !active.tasks.some((t) => t.id === payload.taskId)) {
    const arch = readArchived();
    if (arch.tasks.some((t) => t.id === payload.taskId)) { target = arch; inArchive = true; }
  }
  const op = { id: "op-" + crypto.randomBytes(5).toString("hex"), ts: new Date().toISOString(), type, payload, source };
  const applied = store.applyOp(target, op);
  store.save(target === active ? MIRROR : ARCHIVE, target);
  const pend = readPending();
  pend.ops.push(op);
  writePending(pend.ops);
  return { op, applied, inArchive };
}

/* ---------- 收件箱队列（监听目录里的 .eml） ---------- */
function hashBuf(buf) {
  return crypto.createHash("md5").update(buf).digest("hex");
}
function loadSeen() {
  const f = path.join(DATA_DIR, "seen-eml.json");
  try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return {}; }
}
function saveSeen(seen) {
  fs.writeFileSync(path.join(DATA_DIR, "seen-eml.json"), JSON.stringify(seen, null, 2), "utf8");
}
function scanWatchDirs() {
  const seen = loadSeen();
  let added = 0;
  for (const dir of CONFIG.watchDirs || []) {
    let files = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith(".eml"));
    } catch {
      continue; // 目录不可达（如未挂载）则跳过
    }
    for (const f of files) {
      const full = path.join(dir, f);
      try {
        const buf = fs.readFileSync(full);
        const h = hashBuf(buf);
        if (seen[h]) continue;
        seen[h] = { file: f, dir, at: new Date().toISOString() };
        const parsed = parseEml(buf);
        const id = store.uid("q");
        fs.writeFileSync(
          path.join(QUEUE_DIR, id + ".json"),
          JSON.stringify({ id, hash: h, file: f, dir, receivedAt: new Date().toISOString(), parsed }, null, 2),
          "utf8"
        );
        added++;
        console.log(`[ingest] 收件箱捕获: ${f} (${parsed.subject || "无主题"})`);
      } catch (e) {
        console.warn(`[ingest] 读取失败 ${f}:`, e.message);
      }
    }
  }
  if (added) saveSeen(seen);
  return added;
}
let watchers = [];
function setupWatchers() {
  watchers.forEach((w) => { try { w.close(); } catch {} });
  watchers = [];
  for (const dir of CONFIG.watchDirs || []) {
    try {
      const w = fs.watch(dir, { persistent: false }, () => {
        clearTimeout(dir._t);
        dir._t = setTimeout(scanWatchDirs, 2000); // 防抖：等邮件客户端写完
      });
      watchers.push(w);
    } catch {
      /* 目录不存在时跳过，定时扫描兜底 */
    }
  }
  console.log(`[ingest] 目录监听: ${CONFIG.watchDirs.join(" | ") || "未配置"} (${watchers.length} 个就绪)`);
}
function queueList() {
  try {
    return fs.readdirSync(QUEUE_DIR).filter((f) => f.endsWith(".json")).map((f) => {
      try { return JSON.parse(fs.readFileSync(path.join(QUEUE_DIR, f), "utf8")); } catch { return null; }
    }).filter(Boolean).sort((a, b) => (a.receivedAt < b.receivedAt ? 1 : -1));
  } catch { return []; }
}
function queueTake(id) {
  const file = path.join(QUEUE_DIR, id + ".json");
  try {
    const item = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.mkdirSync(path.join(QUEUE_DIR, "processed"), { recursive: true });
    fs.renameSync(file, path.join(QUEUE_DIR, "processed", id + ".json"));
    return item;
  } catch { return null; }
}

/* ---------- 同步 ---------- */
function syncStatus() {
  const s = readState();
  const pend = readPending();
  const pushed = s.pushedOps || [];
  const unpushed = pend.ops.filter((o) => !pushed.includes(o.id));
  const padb = CONFIG.sync.padb || {};
  return {
    transport: CONFIG.sync.transport,
    lastPushAt: s.lastPushAt || "",
    lastPullAt: s.lastPullAt || "",
    pendingOps: unpushed.length,
    outDir: CONFIG.sync.outDir,
    inDir: CONFIG.sync.inDir,
    padb: { tool: padb.tool, project: padb.project, opsDocId: padb.opsDocId, storeDocId: padb.storeDocId, archiveDocId: padb.archiveDocId || "", encoding: padb.encoding || "fence" },
  };
}

/* padb 传输：push = 读现有 ops 文档 → 合并未推送指令 → save-doc（首次自动 create-doc） */
async function padbPush() {
  const t = CONFIG.sync.padb || {};
  if (!t.tool) return { error: "未配置 padb 工具路径（sync.padb.tool）" };
  if (!t.project) return { error: "未配置知识库/项目 ID（sync.padb.project）" };
  const transport = require("./lib/transport");
  const { runCmd, parseDocId, extractJsonFromPadbOutput, wrapForSave } = transport;
  const tmp = path.join(DATA_DIR, "tmp-ops.json");

  const s = readState();
  const pend = readPending();
  const pushed = s.pushedOps || [];
  const unpushed = pend.ops.filter((o) => !pushed.includes(o.id));

  // 读取云端现有指令包（get-doc --format content 原文 + -o 文件输出）
  let existingOps = [];
  if (t.opsDocId) {
    const g = await transport.padbGetDocRaw(t, t.opsDocId);
    if (!g.ok) console.warn("[sync][padb] 读取现有 ops 文档失败（按空处理）:", g.error);
    else {
      const ex = extractJsonFromPadbOutput(g.text);
      if (ex && Array.isArray(ex.value.ops)) existingOps = ex.value.ops;
      else console.warn("[sync][padb] 现有 ops 文档无法解析为 JSON（按空处理）");
    }
  }
  const merged = [...existingOps, ...unpushed];
  const jsonText = JSON.stringify({ version: 1, from: "local", ops: merged }, null, 2);
  const encoding = t.encoding || "fence";
  fs.writeFileSync(tmp, wrapForSave(jsonText, encoding), "utf8");

  const padbFail = (step, r) => {
    const detail = ((r.stderr || "") + "\n" + (r.stdout || "")).trim().slice(0, 400) || "无输出（可能超时）";
    console.error(`[sync][padb] ${step} 失败:\n${detail}`);
    return { error: `${step} 失败: ${detail}` };
  };
  let opsDocId = t.opsDocId;
  if (!opsDocId) {
    // 真实语法：create-doc [options] <wikiProjectId> <title> <contentFile>；md 格式页面保证围栏 JSON 原样
    const r = await runCmd(t.tool, ["wizard-doc", "create-doc", "--format", "markdown", t.project, "任务管理-ops", tmp]);
    if (!r.ok) return padbFail("create-doc", r);
    opsDocId = parseDocId(r.stdout);
    if (!opsDocId) {
      return { error: "已创建文档「任务管理-ops」，但无法从输出解析文档 ID——请在 ⚙️ 设置中手工填入 sync.padb.opsDocId", created: true };
    }
  } else {
    const r = await runCmd(t.tool, ["wizard-doc", "save-doc", opsDocId, tmp]);
    if (!r.ok) return padbFail("save-doc", r);
  }
  t.opsDocId = String(opsDocId);
  saveConfig();

  s.pushedOps = [...new Set([...pushed, ...unpushed.map((o) => o.id)])];
  s.lastPushAt = new Date().toISOString();
  writeState(s);
  console.log(`[sync][padb] 指令包已上传（新增 ${unpushed.length} 条，累计 ${merged.length} 条，doc=${opsDocId}）`);
  return { ok: true, pushed: unpushed.length, total: merged.length, opsDocId };
}

/* padb 传输：pull = get-doc 主库 → 解析校验 → 备份 → 采纳 */
/* 采纳云端主库/归档 + 重放本地未消费指令（防止 pull 用云端旧状态冲掉本地编辑） */
function adoptRemote(remoteActive, remoteArchive) {
  const bakA = store.backup(MIRROR, BACKUP_DIR);
  const local = store.read(MIRROR) || store.emptyStore();
  remoteActive.consumedOps = [...new Set([...(remoteActive.consumedOps || []), ...(local.consumedOps || [])])];
  fs.writeFileSync(MIRROR, JSON.stringify(remoteActive, null, 2), "utf8");
  let bakAr = null;
  if (remoteArchive && Array.isArray(remoteArchive.tasks)) {
    bakAr = store.backup(ARCHIVE, BACKUP_DIR);
    fs.writeFileSync(ARCHIVE, JSON.stringify(remoteArchive, null, 2), "utf8");
  }
  // 重放：所有「云端尚未消费」的 pending 指令，每轮 pull 都重放。
  // create 幂等（已存在不重建）、patch 幂等（覆盖写），重复执行无害；
  // followup 只在任务被冲掉重建时补一次，不会重复追加。
  // ⚠️ 不可用「重放成功即永久标记」：云端 Agent 每日才消费指令，空档期内
  // 任何一次 pull 都会采纳旧主库把重放出来的任务冲掉且永不恢复
  //（2026-12-15 办公电脑丢任务事故根因）。云端消费后由 consumedOps 接管跳过。
  const pend = readPending();
  const s = readState();
  const consumed = new Set(remoteActive.consumedOps || []);
  let count = 0;
  for (const op of pend.ops) {
    if (consumed.has(op.id)) continue;
    try {
      let target = store.read(MIRROR) || store.emptyStore();
      let inArch = false;
      if (op.type !== "create" && !target.tasks.some((t) => t.id === op.payload.taskId)) {
        const arch = readArchived();
        if (arch.tasks.some((t) => t.id === op.payload.taskId)) { target = arch; inArch = true; }
      }
      if (op.type === "create" && target.tasks.some((t) => t.id === op.payload.id)) continue; // 已存在不重建
      store.applyOp(target, op);
      store.save(inArch ? ARCHIVE : MIRROR, target);
      count++;
    } catch (e) {
      console.warn("[sync] 重放失败（下次 pull 重试）:", e.message);
    }
  }
  delete s.replayedOps; // 旧标记已废弃，清掉防误解
  s.lastPullAt = new Date().toISOString();
  writeState(s);
  if (count) console.log(`[sync] 已重放本地未消费指令 ${count} 条（pull 不冲掉本地编辑）`);
  return {
    activeTasks: remoteActive.tasks.length,
    archiveTasks: remoteArchive && Array.isArray(remoteArchive.tasks) ? remoteArchive.tasks.length : readArchived().tasks.length,
    backup: bakA, archiveBackup: bakAr, replayed: count,
  };
}

async function padbPull() {
  const t = CONFIG.sync.padb || {};
  if (!t.tool) return { error: "未配置 padb 工具路径" };
  if (!t.storeDocId) return { error: "未配置主库文档 ID（sync.padb.storeDocId）——首次需在云端创建主库文档后填入" };
  const transport = require("./lib/transport");
  const { extractJsonFromPadbOutput } = transport;
  const g = await transport.padbGetDocRaw(t, t.storeDocId);
  if (!g.ok) { console.error("[sync][padb] get-doc 主库失败:", g.error); return { error: g.error }; }
  const ex = extractJsonFromPadbOutput(g.text);
  let remote = ex && ex.value;
  if (!remote) {
    return { error: "云端主库内容无法解析为 JSON（可能被神兵 HTML 转换破坏，或尚未产出）" };
  }
  if (!store.valid(remote)) return { error: "云端主库结构非法（缺少 tasks 数组）" };
  // 归档库（可选）
  let remoteArchive = null;
  if (t.archiveDocId) {
    const ga = await transport.padbGetDocRaw(t, t.archiveDocId);
    if (ga.ok) {
      const exa = extractJsonFromPadbOutput(ga.text);
      if (exa && exa.value && Array.isArray(exa.value.tasks)) remoteArchive = exa.value;
    }
  }
  const r = adoptRemote(remote, remoteArchive);
  console.log(`[sync][padb] 已采纳云端主库：${r.activeTasks} 活跃 / ${r.archiveTasks} 归档`);
  return { ok: true, tasks: r.activeTasks, archive: r.archiveTasks, backup: r.backup, archiveBackup: r.archiveBackup, replayed: r.replayed };
}

/* 归档库拉取：padb get-doc 或 folders 读 task-archive.json（可选，未配置/不存在则跳过） */
function foldersPullArchive() {
  const inDir = CONFIG.sync.inDir;
  if (!inDir) return { skipped: "未配置 inDir" };
  const file = path.join(inDir, "task-archive.json");
  if (!fs.existsSync(file)) return { skipped: "云端尚未产出归档" };
  let remote;
  try { remote = JSON.parse(fs.readFileSync(file, "utf8")); } catch { return { skipped: "归档内容非法，跳过" }; }
  if (!remote || !Array.isArray(remote.tasks)) return { skipped: "归档结构非法，跳过" };
  const bak = store.backup(ARCHIVE, BACKUP_DIR);
  fs.writeFileSync(ARCHIVE, JSON.stringify(remote, null, 2), "utf8");
  return { tasks: remote.tasks.length, backup: bak };
}

function syncPush() {
  const outDir = CONFIG.sync.outDir;  if (!outDir) return { error: "未配置 sync.outDir" };
  fs.mkdirSync(outDir, { recursive: true });
  const s = readState();
  const pend = readPending();
  const pushed = s.pushedOps || [];
  const unpushed = pend.ops.filter((o) => !pushed.includes(o.id));
  // 追加式指令包：云端按 op.id 去重
  const outFile = path.join(outDir, "ops.json");
  let existing = [];
  try { existing = JSON.parse(fs.readFileSync(outFile, "utf8")).ops || []; } catch {}
  const merged = [...existing, ...unpushed];
  fs.writeFileSync(outFile, JSON.stringify({ version: 1, from: "local", ops: merged }, null, 2), "utf8");
  s.pushedOps = [...new Set([...pushed, ...unpushed.map((o) => o.id)])];
  s.lastPushAt = new Date().toISOString();
  writeState(s);
  console.log(`[sync] 已推送指令包 ops.json（新增 ${unpushed.length} 条）`);
  return { ok: true, pushed: unpushed.length, total: merged.length };
}
function syncPull() {
  const inDir = CONFIG.sync.inDir;
  if (!inDir) return { error: "未配置 sync.inDir" };
  const file = path.join(inDir, "task-store.json");
  if (!fs.existsSync(file)) return { error: `未找到 ${file}（云端尚未产出或 MCP 未下载）` };
  let remote;
  try {
    remote = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    return { error: "云端主库 JSON 非法，拒绝采纳：" + e.message };
  }
  if (!store.valid(remote)) return { error: "云端主库结构非法（缺少 tasks 数组）" };
  let remoteArchive = null;
  const aFile = path.join(inDir, "task-archive.json");
  if (fs.existsSync(aFile)) {
    try {
      const ra = JSON.parse(fs.readFileSync(aFile, "utf8"));
      if (ra && Array.isArray(ra.tasks)) remoteArchive = ra;
    } catch { /* 归档非法则跳过 */ }
  }
  const r = adoptRemote(remote, remoteArchive);
  return { ok: true, tasks: r.activeTasks, archive: r.archiveTasks, backup: r.backup, archiveBackup: r.archiveBackup, replayed: r.replayed };
}

/* ---------- HTTP 工具 ---------- */
function sendJSON(res, code, obj, extraHeaders) {
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > 20 * 1024 * 1024) { reject(new Error("body too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}
async function readJSON(req) {
  try { return JSON.parse((await readBody(req)).toString("utf8") || "{}"); } catch { return {}; }
}
function serveStatic(req, res, urlPath) {
  if (urlPath === "/") urlPath = "/index.html";
  const file = path.normalize(path.join(PUBLIC_DIR, urlPath));
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end("Forbidden"); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end("Not Found"); }
    res.writeHead(200, { "Content-Type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream", "Cache-Control": "no-cache" });
    res.end(buf);
  });
}

/* ---------- 路由 ---------- */
const server = http.createServer(async (req, res) => {
  try {
    await handleRequest(req, res);
  } catch (e) {
    console.error("[error] 路由异常:", e.message);
    try { sendJSON(res, 500, { error: "服务器内部错误：" + e.message }); } catch {}
  }
});

async function handleRequest(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const pathname = decodeURIComponent(url.pathname);

  /* 应用层访问控制：限本机模式 */
  if (RESTRICT_LOOPBACK && !/^::ffff:127\.|^\[::1\]|^127\./.test(req.socket.remoteAddress || "")) {
    return sendJSON(res, 403, { error: "本服务已配置为仅限本机访问" });
  }

  /* ---- 登录（无需会话） ---- */
  if (pathname === "/api/auth/status") {
    const logged = auth.isAuthed(req);
    return sendJSON(res, 200, { loginRequired: auth.get().loginRequired, loggedIn: logged, username: logged ? auth.get().username : null });
  }
  if (pathname === "/api/auth/login" && req.method === "POST") {
    const b = await readJSON(req);
    const token = auth.login(b.username, b.password);
    if (!token) return sendJSON(res, 401, { error: "用户名或密码错误" });
    res.setHeader("Set-Cookie", `pps_token=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=604800`);
    return sendJSON(res, 200, { ok: true });
  }
  if (pathname === "/api/auth/logout" && req.method === "POST") {
    auth.logout(req);
    res.setHeader("Set-Cookie", "pps_token=; Path=/; Max-Age=0");
    return sendJSON(res, 200, { ok: true });
  }

  /* ---- 受保护接口 ---- */
  if (pathname.startsWith("/api/") && auth.get().loginRequired && !auth.isAuthed(req)) {
    return sendJSON(res, 401, { error: "需要登录" });
  }

  if (pathname === "/api/health") return sendJSON(res, 200, { ok: true, time: new Date().toISOString() });

  if (pathname === "/api/bootstrap") {
    return sendJSON(res, 200, {
      store: mergedStore(),
      sync: syncStatus(),
      queueCount: queueList().length,
      llmReady: !!(CONFIG.llm.baseUrl && CONFIG.llm.model),
    });
  }

  if (pathname === "/api/config") {
    if (req.method === "GET") {
      return sendJSON(res, 200, {
        llm: { baseUrl: CONFIG.llm.baseUrl, apiKey: CONFIG.llm.apiKey ? "已设置" : "", model: CONFIG.llm.model, authMode: CONFIG.llm.authMode || "auto" },
        me: CONFIG.me,
        watchDirs: CONFIG.watchDirs,
        sync: CONFIG.sync,
      });
    }
    if (req.method === "PUT") {
      const b = await readJSON(req);
      if (b.llm) {
        CONFIG.llm.baseUrl = String(b.llm.baseUrl || "").trim();
        CONFIG.llm.model = String(b.llm.model || "").trim();
        if (b.llm.apiKey && b.llm.apiKey !== "已设置") CONFIG.llm.apiKey = String(b.llm.apiKey).trim();
        if (b.llm.authMode && ["auto", "bearer", "raw"].includes(b.llm.authMode)) CONFIG.llm.authMode = b.llm.authMode;
      }
      if (b.me) CONFIG.me = {
        name: String(b.me.name || "").trim().slice(0, 20),
        aliases: String(b.me.aliases || "").trim().slice(0, 100),
        superior: String(b.me.superior || "").trim().slice(0, 20),
      };
      if (b.watchDirs) CONFIG.watchDirs = b.watchDirs.map((d) => String(d).trim()).filter(Boolean).slice(0, 4);
      if (b.sync) {
        CONFIG.sync.transport = b.sync.transport === "padb" ? "padb" : "folders";
        if (b.sync.outDir !== undefined) CONFIG.sync.outDir = String(b.sync.outDir).trim();
        if (b.sync.inDir !== undefined) CONFIG.sync.inDir = String(b.sync.inDir).trim();
        CONFIG.sync.padb = { ...CONFIG.sync.padb, ...(b.sync.padb || {}) };
        for (const k of ["tool", "project", "opsDocId", "storeDocId", "archiveDocId", "encoding"]) {
          if (CONFIG.sync.padb[k] !== undefined) CONFIG.sync.padb[k] = String(CONFIG.sync.padb[k] || "").trim();
        }
      }
      saveConfig();
      setupWatchers();
      return sendJSON(res, 200, { ok: true });
    }
  }

  if (pathname === "/api/llm/test" && req.method === "POST") {
    // 优先用表单当前输入值测试（未保存也可测）；Key 留空时沿用已保存的
    const b = await readJSON(req);
    const cfg = { ...CONFIG.llm };
    if (b.llm) {
      if (b.llm.baseUrl) cfg.baseUrl = String(b.llm.baseUrl).trim();
      if (b.llm.model) cfg.model = String(b.llm.model).trim();
      if (b.llm.apiKey && b.llm.apiKey !== "已设置") cfg.apiKey = String(b.llm.apiKey).trim();
    }
    return sendJSON(res, 200, await llm.testLlm(cfg));
  }

  if (pathname === "/api/store" && req.method === "GET") {
    return sendJSON(res, 200, mergedStore());
  }

  /* 手动指令：patch / followup / create */
  if (pathname === "/api/ops" && req.method === "POST") {
    const b = await readJSON(req);
    if (b.type === "create" && b.payload && !b.payload.id) b.payload.id = store.uid("t");
    try {
      const r = applyLocalOp(b.type, b.payload || {}, { kind: "manual" });
      return sendJSON(res, 200, { ok: true, opId: r.op.id, task: mergedStore().tasks.find((t) => t.id === (r.applied && r.applied.taskId) || t.id === b.payload.taskId) || null });
    } catch (e) {
      return sendJSON(res, 400, { error: e.message });
    }
  }

  /* ---- 摄入 ---- */
  if (pathname === "/api/ingest" && req.method === "POST") {
    const b = await readJSON(req);
    let meta, text;
    if (b.emlBase64) {
      try {
        const parsed = parseEml(Buffer.from(String(b.emlBase64), "base64"));
        meta = { from: parsed.from, fromEmail: parsed.fromEmail, subject: parsed.subject, date: parsed.date, messageId: parsed.messageId };
        text = parsed.text || "";
        if (!text) text = parsed.subject || "";
      } catch (e) {
        return sendJSON(res, 400, { error: "eml 解析失败：" + e.message });
      }
    } else {
      text = String(b.text || "");
      meta = { from: "", fromEmail: "", subject: "", date: new Date().toISOString().slice(0, 10), messageId: "", ...(b.meta || {}) };
      if (!text.trim()) return sendJSON(res, 400, { error: "内容为空" });
    }
    const draft = await llm.analyze(CONFIG.llm, { meta, text, me: CONFIG.me });
    if (draft.error) console.warn("[ingest] LLM 调用失败，已降级启发式:", draft.error);
    return sendJSON(res, 200, { meta, draft });
  }

  if (pathname === "/api/ingest/confirm" && req.method === "POST") {
    const b = await readJSON(req);
    const meta = b.meta || {};
    const source = meta.subject || meta.from ? { kind: "email", from: meta.from || "", fromEmail: meta.fromEmail || "", subject: meta.subject || "", date: meta.date || "" } : { kind: "manual" };

    /* 会议纪要模式：批量入库多待办 */
    if (Array.isArray(b.tasks) && b.tasks.length) {
      const common = b.common || {};
      const data = store.read(MIRROR) || store.emptyStore();
      const imported = [];
      const todayStr = new Date().toISOString().slice(0, 10);
      for (const t of b.tasks) {
        const name = String(t.name || "").trim();
        if (!name) continue;
        const tid = String(t.id || "").trim() || store.uid("t");
        let term = "短期";
        const sd = todayStr, dd = String(t.dueDate || "");
        if (/^\d{4}-\d{2}-\d{2}$/.test(dd) && (new Date(dd) - new Date(sd)) / 864e5 > 30) term = "长期";
        const payload = {
          id: tid,
          name, category: String(common.category || "会议纪要"), detail: String(t.detail || ""),
          subjectPatterns: Array.isArray(t.subjectPatterns) ? t.subjectPatterns : [],
          startDate: sd, dueDate: dd, executor: String(t.executor || "").trim() || (CONFIG.me.name || "我"),
          proposer: String(common.proposer || "").trim() || (meta.from || "").replace(/<.*>/, "").trim(),
          proposerEmail: meta.fromEmail || "", priority: t.priority || "中", term,
          subtasks: [], progress: 0, source,
        };
        const r = applyLocalOp("create", payload, source);
        imported.push(r.applied.taskId);
      }
      if (!imported.length) return sendJSON(res, 400, { error: "没有可入库的待办（名称均为空）" });
      return sendJSON(res, 200, { ok: true, imported: imported.length });
    }

    /* 单任务模式 */
    const f = b.fields || {};
    if (!f.id) f.id = store.uid("t"); // 本地预生成任务 ID，云端 create 指令共用同一 ID
    try {
      let type, payload;
      if (b.matchTaskId) {
        type = "followup";
        payload = {
          taskId: b.matchTaskId,
          summary: f.followupSummary || "邮件跟进",
          progressTo: f.progressTo,
          subtaskDone: [],
          source,
        };
      } else {
        type = "create";
        payload = {
          id: f.id,
          name: f.name, category: f.category, detail: f.detail,
          subjectPatterns: f.subjectPatterns || [],
          startDate: f.startDate || new Date().toISOString().slice(0, 10),
          dueDate: f.dueDate,
          executor: String(f.executor || "").trim() || (CONFIG.me.name || "我"), proposer: f.proposer, proposerEmail: f.proposerEmail,
          priority: f.priority, term: f.term,
          subtasks: f.subtasks || [],
          progress: f.progressTo || 0,
          source,
        };
      }
      const r = applyLocalOp(type, payload, source);
      const task = mergedStore().tasks.find((t) => t.id === (r.applied && r.applied.taskId) || t.id === b.matchTaskId);
      return sendJSON(res, 200, { ok: true, opId: r.op.id, task });
    } catch (e) {
      return sendJSON(res, 400, { error: e.message });
    }
  }

  if (pathname === "/api/ingest/queue" && req.method === "GET") {
    scanWatchDirs();
    return sendJSON(res, 200, { items: queueList() });
  }
  if (pathname === "/api/ingest/queue/take" && req.method === "POST") {
    const b = await readJSON(req);
    const item = queueTake(b.id);
    if (!item) return sendJSON(res, 404, { error: "队列项不存在或已处理" });
    return sendJSON(res, 200, { item });
  }

  /* 分析/忽略完成后，把监听目录中的源 .eml 移入该目录下的「已处理」子目录 */
  if (pathname === "/api/ingest/source/move" && req.method === "POST") {
    const b = await readJSON(req);
    const dir = String(b.dir || "");
    const file = path.basename(String(b.file || "").replace(/[\\/]/g, "_")); // 仅取文件名，防路径穿越
    const realDir = path.resolve(dir);
    const allowed = (CONFIG.watchDirs || []).map((d) => path.resolve(d));
    if (!allowed.includes(realDir)) return sendJSON(res, 400, { error: "目录不在监听列表中，拒绝移动" });
    if (!file || !/\.(eml|txt)$/i.test(file)) return sendJSON(res, 400, { error: "文件名非法" });
    const src = path.join(realDir, file);
    if (!fs.existsSync(src)) return sendJSON(res, 200, { ok: true, already: true }); // 已移走视为成功
    const destDir = path.join(realDir, "已处理");
    fs.mkdirSync(destDir, { recursive: true });
    let dest = path.join(destDir, file);
    if (fs.existsSync(dest)) {
      const ext = path.extname(file);
      dest = path.join(destDir, path.basename(file, ext) + "-" + Date.now() + ext);
    }
    fs.renameSync(src, dest);
    return sendJSON(res, 200, { ok: true, dest: path.join("已处理", path.basename(dest)) });
  }

  /* 收件箱恢复：分析失败的条目放回队列以便重试 */
  if (pathname === "/api/ingest/queue/restore" && req.method === "POST") {
    const b = await readJSON(req);
    if (!b.item || !b.item.id) return sendJSON(res, 400, { error: "缺少 item" });
    fs.writeFileSync(path.join(QUEUE_DIR, b.item.id + ".json"), JSON.stringify(b.item, null, 2), "utf8");
    return sendJSON(res, 200, { ok: true });
  }

  /* 收件箱忽略：指纹级忽略，后续扫描不再捕获 */
  if (pathname === "/api/ingest/queue/ignore" && req.method === "POST") {
    const b = await readJSON(req);
    const item = queueTake(b.id);
    if (!item) return sendJSON(res, 404, { error: "队列项不存在" });
    const seen = loadSeen();
    seen[item.hash] = { file: item.file, dir: item.dir, at: new Date().toISOString(), ignored: true };
    saveSeen(seen);
    return sendJSON(res, 200, { ok: true });
  }

  /* ---- 同步 ---- */
  if (pathname === "/api/sync/status" && req.method === "GET") return sendJSON(res, 200, syncStatus());
  if (pathname === "/api/sync/push" && req.method === "POST") {
    const r = CONFIG.sync.transport === "padb" ? await padbPush() : syncPush();
    return sendJSON(res, r.error ? 400 : 200, r);
  }
  if (pathname === "/api/sync/pull" && req.method === "POST") {
    const r = CONFIG.sync.transport === "padb" ? await padbPull() : syncPull();
    // 归档库拉取（两种传输共用逻辑：从 sync-in 或 padb 读 task-archive）
    let archResult = null;
    try {
      archResult = CONFIG.sync.transport === "padb" ? await padbPullArchive() : foldersPullArchive();
    } catch (e) { archResult = { error: String(e.message || e) }; }
    if (r.ok !== false) r.archive = archResult && (archResult.tasks != null ? archResult.tasks : (archResult.error || "未配置"));
    return sendJSON(res, r.error ? 400 : 200, r);
  }

  if (req.method === "GET") return serveStatic(req, res, pathname);
  return sendJSON(res, 404, { error: "Not Found" });
}


/* ---------- 启动 ---------- */
auth.init(ROOT);
ensureConfig();
ensureStore();
setupWatchers();
setInterval(scanWatchDirs, 60000).unref();

server.listen(PORT, HOST || "0.0.0.0", () => {
  console.log("");
  console.log("  📥 个人任务管理（公司版）已启动");
  console.log(`  ➜  http://localhost:${PORT}`);
  if (RESTRICT_LOOPBACK) console.log(`  🔒 仅本机访问模式（HOST=${HOST}）`);
  console.log(`  🤖 LLM: ${CONFIG.llm.baseUrl ? CONFIG.llm.model + " @ " + CONFIG.llm.baseUrl : "未配置（摄入走启发式草案）"}`);
  console.log("");
});
