"use strict";
/* LLM 分析（OpenAI 兼容 chat/completions）+ 无 LLM 时的启发式草案 */

function heuristicDraft(text, meta) {
  const t = text || "";
  const subject = (meta && meta.subject) || "";
  const urgent = /(紧急|急|立即|马上|今晚|今天下班|下班前|asap|红线|越快越好)/i.test(t);
  const high = /(本周|周五|deadline|限期|尽快|请于)/i.test(t);
  let dueDate = "";
  const iso = t.match(/\b(20\d{2})-(\d{2})-(\d{2})\b/);
  const cn = t.match(/(\d{1,2})月(\d{1,2})[日号]/);
  try {
    if (iso) dueDate = iso[0];
    else if (cn) {
      const year = meta && meta.date ? Number(meta.date.slice(0, 4)) : new Date().getFullYear();
      dueDate = `${year}-${String(cn[1]).padStart(2, "0")}-${String(cn[2]).padStart(2, "0")}`;
    }
  } catch {}
  const firstLine = t.split(/\r?\n/).map((s) => s.trim()).find((s) => s.length > 3) || subject || "未命名任务";
  return {
    fields: {
      name: (subject || firstLine).slice(0, 40),
      category: "",
      detail: t.slice(0, 300),
      dueDate,
      executor: "我",
      proposer: (meta && (meta.from || "").replace(/<.*>/, "").trim()) || "",
      proposerEmail: (meta && (meta.fromEmail || ((meta.from || "").match(/<([^>]+)>/) || [])[1] || "")) || "",
      priority: urgent ? "紧急" : high ? "高" : "中",
      term: "短期",
      followupSummary: subject ? `来自邮件「${subject}」` : "",
      progressTo: null,
      subtasks: [],
      isNewTask: true,
    },
    byHeuristic: true,
  };
}

function clampInt(v, lo, hi) {
  const n = Number(v);
  if (Number.isNaN(n)) return null;
  return Math.max(lo, Math.min(hi, Math.round(n)));
}
function sanitize(d) {
  const f = d.fields || d;
  const out = {
    name: String(f.name || "").slice(0, 60),
    category: String(f.category || "").slice(0, 20),
    detail: String(f.detail || "").slice(0, 2000),
    startDate: /^\d{4}-\d{2}-\d{2}$/.test(f.startDate || "") ? f.startDate : "",
    dueDate: /^\d{4}-\d{2}-\d{2}$/.test(f.dueDate || "") ? f.dueDate : "",
    executor: String(f.executor || "我").slice(0, 20),
    proposer: String(f.proposer || "").slice(0, 30),
    proposerEmail: String(f.proposerEmail || "").slice(0, 80),
    priority: ["紧急", "高", "中", "低"].includes(f.priority) ? f.priority : "中",
    term: f.term === "长期" ? "长期" : "短期",
    followupSummary: String(f.followupSummary || "").slice(0, 200),
    progressTo: f.progressTo == null ? null : clampInt(f.progressTo, 0, 100),
    subtasks: (Array.isArray(f.subtasks) ? f.subtasks : [])
      .filter((s) => s && String(s.title || "").trim())
      .slice(0, 10)
      .map((s) => ({ title: String(s.title).trim().slice(0, 60), eta: /^\d{4}-\d{2}-\d{2}$/.test(s.eta || "") ? s.eta : "" })),
    isNewTask: f.isNewTask !== false,
  };
  if (!out.name) throw new Error("LLM 结果缺少任务名称");
  return out;
}

async function analyze(cfg, { meta, text }) {
  if (!cfg || !cfg.baseUrl || !cfg.model) return heuristicDraft(text, meta);
  const sys = [
    "你是公司邮件任务解析助手。分析邮件内容，提取结构化任务信息。",
    "输出为一个 JSON 对象，必须包含以下全部字段：",
    "- name（必填）：任务名称，从主题或正文提炼，≤40字；",
    "- category：任务类别（如 会议纪要 / 安全测试 / 预算 / 合规培训…按内容归纳）；",
    "- detail：任务详情，用一两句话概括要做的事；",
    "- startDate / dueDate：YYYY-MM-DD；startDate 为任务开始（未提及则用邮件日期），dueDate 为邮件要求的完成/反馈截止时间（未提及为空串）；",
    "- priority（紧急/高/中/低）：结合催办措辞、截止时间临近程度判定；",
    "- term：预计数天~两周内完成为「短期」，跨度一个月以上或持续性质为「长期」；",
    "- proposer（提出方）与 proposerEmail：这封邮件是谁提出/安排的这个任务——默认取发件人；如果是转发/代提，填实际提出任务的人；proposer 只填人名（≤10字），邮箱放 proposerEmail；",
    "- followupSummary：如果这封邮件是已知任务的跟进（催办/认可/更新进度），用一句话概括它带来的变化，否则概括任务来源；",
    "- progressTo：仅当邮件明确表达了进度或完成情况时给出 0-100 整数，否则为 null；",
    "- subtasks：把任务拆解为可跟进的子任务（一般 2-6 个），每个含 title 和 eta（YYYY-MM-DD，无法判断则为空串）；",
    "- isNewTask：邮件像新任务时 true，像已知任务的跟随时 false。",
    "只输出这一个 JSON 对象，不要输出任何其他文字、解释或代码块标记。",
  ].join("\n");
  const user = [
    meta ? `发件人: ${meta.from || ""} <${meta.fromEmail || ""}>\n日期: ${meta.date || ""}\n主题: ${meta.subject || ""}\n` : "",
    "邮件正文/内容:\n" + (text || "").slice(0, 6000),
  ].join("\n");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);
  try {
    const url = cfg.baseUrl.replace(/\/+$/, "") + "/chat/completions";
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.apiKey || ""}` },
      body: JSON.stringify({
        model: cfg.model,
        messages: [{ role: "system", content: sys }, { role: "user", content: user }],
        temperature: 0.2,
        response_format: { type: "json_object" },
      }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`LLM HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const data = await res.json();
    let content = (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || "";
    content = content.replace(/```(json)?/g, "").trim();
    const fields = JSON.parse(content);
    if (!fields.name && meta && meta.subject) fields.name = String(meta.subject).slice(0, 40); // 兜底：缺 name 用主题
    if (fields.proposerEmail && String(fields.proposer || "").includes(fields.proposerEmail)) {
      fields.proposer = String(fields.proposer).replace(fields.proposerEmail, "").replace(/[<>\s]+/g, " ").trim();
    }
    if (!fields.proposerEmail && /[\w.+-]+@[\w.-]+/.test(String(fields.proposer || ""))) {
      const m = String(fields.proposer).match(/[\w.+-]+@[\w.-]+/);
      fields.proposerEmail = m[0];
      fields.proposer = String(fields.proposer).replace(m[0], "").replace(/[<>\s]+/g, " ").trim();
    }
    return { fields: sanitize({ fields }), byHeuristic: false };
  } catch (e) {
    console.warn("[llm] 解析失败降级:", String(e.message || e).slice(0, 200));
    return { fields: heuristicDraft(text, meta).fields, byHeuristic: true, error: String(e.message || e) };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { analyze, heuristicDraft, sanitize };
