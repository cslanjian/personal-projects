"use strict";
/* 任务主库引擎：读校验、写、备份轮转、指令应用（create/followup/patch） */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const uid = (p) => (p || "t") + "-" + crypto.randomBytes(5).toString("hex");

/* 从任务名推导主题关键词（预筛匹配键）：CJK二元组 + 拉丁/数字串，滤停用词 */
const PATTERN_STOPS = new Set(["请", "的", "与", "和", "及", "并", "于", "在", "就", "把", "被", "让",
  "完成", "提交", "反馈", "整理", "准备", "材料", "工作", "相关", "进行", "形成", "上报",
  "填报", "汇报", "会议", "纪要", "任务", "事宜", "通知", "审批", "请于", "尽快", "今日", "明日"]);
function derivePatterns(name) {
  const s = String(name || "");
  if (!s) return [];
  const out = [];
  const runs = s.match(/[\u4e00-\u9fa5]{2,}|[A-Za-z0-9][A-Za-z0-9+.\-]{1,}/g) || [];
  for (const run of runs) {
    if (/[A-Za-z0-9]/.test(run) && run.length >= 2 && !PATTERN_STOPS.has(run)) { out.push(run.trim()); continue; }
    if (!/[\u4e00-\u9fa5]/.test(run)) continue;
    if (run.length <= 6 && !PATTERN_STOPS.has(run)) { out.push(run); continue; }
    for (let i = 0; i + 2 <= run.length && out.length < 10; i += 2) {
      const bg = run.slice(i, i + 2);
      if (!PATTERN_STOPS.has(bg) && !out.includes(bg)) out.push(bg);
    }
    if (run.length >= 2 && out.length < 10) out.push(run.slice(0, 12));
  }
  return [...new Set(out)].filter(Boolean).slice(0, 10);
}
function cleanPatterns(arr) {
  if (!Array.isArray(arr)) return null;
  const out = [];
  for (const x of arr) {
    const v = String(x || "").trim();
    if (v.length >= 2 && v.length <= 30 && !out.some((y) => y.toLowerCase() === v.toLowerCase())) out.push(v);
  }
  return out.slice(0, 10);
}
const now = () => new Date().toISOString();

function emptyStore() {
  return { version: 1, updatedAt: now(), consumedOps: [], tasks: [] };
}
function valid(data) {
  return !!(data && Array.isArray(data.tasks) && typeof data.updatedAt === "string");
}
function read(file) {
  try {
    const d = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!valid(d)) return null;
    return d;
  } catch {
    return null;
  }
}
function save(file, data) {
  data.updatedAt = now();
  fs.writeFileSync(file, JSON.stringify(data, null, 2), "utf8");
}
function backup(file, dir, keep = 20) {
  if (!fs.existsSync(file)) return null;
  fs.mkdirSync(dir, { recursive: true });
  const name = path.basename(file).replace(/\.json$/, "") + "-" + new Date().toISOString().replace(/[:.]/g, "-") + ".json";
  fs.copyFileSync(file, path.join(dir, name));
  const all = fs.readdirSync(dir).filter((f) => f.startsWith(path.basename(file).replace(/\.json$/, ""))).sort();
  while (all.length > keep) fs.unlinkSync(path.join(dir, all.shift()));
  return name;
}

/* 应用一条指令，非法时抛错（调用方负责不让脏数据入库） */
function applyOp(data, op) {
  if (!op || !op.id || !op.type) throw new Error("指令缺少 id/type");
  const p = op.payload || {};
  const t = op.type === "create" ? null : data.tasks.find((x) => x.id === p.taskId);

  if (op.type === "delete") {
    const i = data.tasks.findIndex((x) => x.id === p.taskId);
    if (i < 0) throw new Error("任务不存在: " + p.taskId);
    data.tasks.splice(i, 1);
    data.updatedAt = now();
    return { taskId: p.taskId, deleted: true };
  }

  if (op.type === "create") {
    const task = {
      id: p.id || uid(),
      name: String(p.name || "").trim(),
      category: String(p.category || ""),
      detail: String(p.detail || ""),
      startDate: p.startDate || "",
      dueDate: p.dueDate || "",
      executor: String(p.executor || "我"),
      proposer: String(p.proposer || ""),
      proposerEmail: String(p.proposerEmail || ""),
      subjectPatterns: (cleanPatterns(p.subjectPatterns) || []).length ? cleanPatterns(p.subjectPatterns) : derivePatterns(p.name),
      priority: p.priority || "中",
      term: p.term || "短期",
      status: p.status || "进行中",
      progress: Math.max(0, Math.min(100, Number(p.progress) || 0)),
      subtasks: (p.subtasks || []).map((s) => ({ id: s.id || uid("s"), title: String(s.title || ""), eta: s.eta || "", done: !!s.done })),
      followups: [],
      createdAt: now(),
    };
    if (!task.name) throw new Error("任务缺少名称");
    if (op.payload.source) {
      task.followups.push({
        id: uid("f"), ts: now(), source: op.payload.source,
        summary: "任务创建（来源邮件分析）", progressFrom: task.progress, progressTo: task.progress,
      });
    }
    data.tasks.unshift(task);
    data.updatedAt = now();
    return { taskId: task.id };
  }

  if (!t) throw new Error("任务不存在: " + p.taskId);

  if (op.type === "followup") {
    const from = t.progress;
    const to = p.progressTo != null ? Math.max(0, Math.min(100, Number(p.progressTo))) : from;
    t.followups.unshift({
      id: uid("f"), ts: now(),
      source: p.source || { kind: "manual" },
      summary: String(p.summary || ""),
      progressFrom: from, progressTo: to,
    });
    t.progress = to;
    (p.subtaskDone || []).forEach((id) => {
      const s = (t.subtasks || []).find((x) => x.id === id);
      if (s) s.done = true;
    });
    if (to === 100) t.status = "已完成";
    data.updatedAt = now();
    return { taskId: t.id, from, to };
  }

  if (op.type === "patch") {
    const allow = ["name", "category", "detail", "startDate", "dueDate", "executor", "proposer", "proposerEmail", "priority", "term", "status", "subjectPatterns"];
    for (const k of allow) {
      if (p[k] !== undefined) t[k] = String(p[k]);
    }
    if (p.progress !== undefined) t.progress = Math.max(0, Math.min(100, Number(p.progress) || 0));
    if (p.subjectPatterns !== undefined) {
      const cleaned = cleanPatterns(p.subjectPatterns);
      if (cleaned) t.subjectPatterns = cleaned;
    }
    if (p.subtask) {
      const s = (t.subtasks || []).find((x) => x.id === p.subtask.id);
      if (s) {
        if (p.subtask.done !== undefined) s.done = !!p.subtask.done;
        if (p.subtask.title !== undefined) s.title = String(p.subtask.title);
        if (p.subtask.eta !== undefined) s.eta = String(p.subtask.eta);
      }
    }
    if (p.newSubtask) {
      (t.subtasks || []).push({ id: uid("s"), title: String(p.newSubtask.title || ""), eta: p.newSubtask.eta || "", done: false });
    }
    if (p.removeSubtaskId) t.subtasks = (t.subtasks || []).filter((x) => x.id !== p.removeSubtaskId);
    data.updatedAt = now();
    return { taskId: t.id };
  }

  throw new Error("未知指令类型: " + op.type);
}

module.exports = { emptyStore, valid, read, save, backup, applyOp, uid, now, derivePatterns, cleanPatterns };
