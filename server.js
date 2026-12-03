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
  llm: { baseUrl: "", apiKey: "", model: "" },
  watchDirs: [],
  sync: { outDir: "", inDir: "" },
};
function ensureConfig() {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const c = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
      CONFIG = { ...CONFIG, ...c, llm: { ...CONFIG.llm, ...(c.llm || {}) }, sync: { ...CONFIG.sync, ...(c.sync || {}) } };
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
  if (!fs.existsSync(PENDING)) fs.writeFileSync(PENDING, JSON.stringify({ ops: [] }, null, 2), "utf8");
  if (!fs.existsSync(STATE)) fs.writeFileSync(STATE, JSON.stringify({ pushedOps: [], lastPullAt: "", lastPushAt: "" }, null, 2), "utf8");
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

/* 本地立即应用一条指令：改镜像 + 追加到待推送指令流 */
function applyLocalOp(type, payload, source) {
  const data = store.read(MIRROR) || store.emptyStore();
  const op = { id: "op-" + crypto.randomBytes(5).toString("hex"), ts: new Date().toISOString(), type, payload, source };
  const applied = store.applyOp(data, op);
  store.save(MIRROR, data);
  const pend = readPending();
  pend.ops.push(op);
  writePending(pend.ops);
  return { op, applied };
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
  return {
    lastPushAt: s.lastPushAt || "",
    lastPullAt: s.lastPullAt || "",
    pendingOps: unpushed.length,
    outDir: CONFIG.sync.outDir,
    inDir: CONFIG.sync.inDir,
  };
}
function syncPush() {
  const outDir = CONFIG.sync.outDir;
  if (!outDir) return { error: "未配置 sync.outDir" };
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
  const bak = store.backup(MIRROR, BACKUP_DIR);
  const local = store.read(MIRROR) || store.emptyStore();
  // 保留本地已记录的 consumedOps 合并进云端库，避免覆盖游标
  remote.consumedOps = [...new Set([...(remote.consumedOps || []), ...(local.consumedOps || [])])];
  fs.writeFileSync(MIRROR, JSON.stringify(remote, null, 2), "utf8");
  const s = readState();
  s.lastPullAt = new Date().toISOString();
  writeState(s);
  console.log(`[sync] 已采纳云端主库（备份 ${bak}）：${remote.tasks.length} 个任务`);
  return { ok: true, tasks: remote.tasks.length, backup: bak };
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
      store: store.read(MIRROR) || store.emptyStore(),
      sync: syncStatus(),
      queueCount: queueList().length,
      llmReady: !!(CONFIG.llm.baseUrl && CONFIG.llm.model),
    });
  }

  if (pathname === "/api/config") {
    if (req.method === "GET") {
      return sendJSON(res, 200, {
        llm: { baseUrl: CONFIG.llm.baseUrl, apiKey: CONFIG.llm.apiKey ? "已设置" : "", model: CONFIG.llm.model },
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
      }
      if (Array.isArray(b.watchDirs)) CONFIG.watchDirs = b.watchDirs.map((d) => String(d).trim()).filter(Boolean).slice(0, 4);
      if (b.sync) CONFIG.sync = { outDir: String(b.sync.outDir || "").trim(), inDir: String(b.sync.inDir || "").trim() };
      saveConfig();
      setupWatchers();
      return sendJSON(res, 200, { ok: true });
    }
  }

  if (pathname === "/api/store" && req.method === "GET") {
    return sendJSON(res, 200, store.read(MIRROR) || store.emptyStore());
  }

  /* 手动指令：patch / followup / create */
  if (pathname === "/api/ops" && req.method === "POST") {
    const b = await readJSON(req);
    try {
      const r = applyLocalOp(b.type, b.payload || {}, { kind: "manual" });
      return sendJSON(res, 200, { ok: true, opId: r.op.id, task: (store.read(MIRROR).tasks.find((t) => t.id === (r.applied && r.applied.taskId) || t.id === b.payload.taskId)) || null });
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
      meta = { from: "", fromEmail: "", subject: "", date: new Date().toISOString().slice(0, 10), messageId: "" };
      if (!text.trim()) return sendJSON(res, 400, { error: "内容为空" });
    }
    const draft = await llm.analyze(CONFIG.llm, { meta, text });
    if (draft.error) console.warn("[ingest] LLM 调用失败，已降级启发式:", draft.error);
    return sendJSON(res, 200, { meta, draft });
  }

  if (pathname === "/api/ingest/confirm" && req.method === "POST") {
    const b = await readJSON(req);
    const f = b.fields || {};
    const meta = b.meta || {};
    const source = meta.subject || meta.from ? { kind: "email", from: meta.from || "", fromEmail: meta.fromEmail || "", subject: meta.subject || "", date: meta.date || "" } : { kind: "manual" };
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
          name: f.name, category: f.category, detail: f.detail,
          startDate: f.startDate || new Date().toISOString().slice(0, 10),
          dueDate: f.dueDate, feedbackDate: f.feedbackDate,
          executor: f.executor, pmo: f.pmo, pmoEmail: f.pmoEmail,
          priority: f.priority, term: f.term,
          subtasks: f.subtasks || [],
          progress: f.progressTo || 0,
          source,
        };
      }
      const r = applyLocalOp(type, payload, source);
      const s = store.read(MIRROR);
      const task = s.tasks.find((t) => t.id === (r.applied && r.applied.taskId) || t.id === b.matchTaskId);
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

  /* ---- 同步 ---- */
  if (pathname === "/api/sync/status" && req.method === "GET") return sendJSON(res, 200, syncStatus());
  if (pathname === "/api/sync/push" && req.method === "POST") return sendJSON(res, 200, syncPush());
  if (pathname === "/api/sync/pull" && req.method === "POST") {
    const r = syncPull();
    return sendJSON(res, r.error ? 400 : 200, r);
  }

  if (req.method === "GET") return serveStatic(req, res, pathname);
  return sendJSON(res, 404, { error: "Not Found" });
});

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
