"use strict";
/* 任务主库引擎：读校验、写、备份轮转、指令应用（create/followup/patch） */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const uid = (p) => (p || "t") + "-" + crypto.randomBytes(5).toString("hex");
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
    const allow = ["name", "category", "detail", "startDate", "dueDate", "executor", "proposer", "proposerEmail", "priority", "term", "status"];
    for (const k of allow) {
      if (p[k] !== undefined) t[k] = String(p[k]);
    }
    if (p.progress !== undefined) t.progress = Math.max(0, Math.min(100, Number(p.progress) || 0));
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

module.exports = { emptyStore, valid, read, save, backup, applyOp, uid, now };
