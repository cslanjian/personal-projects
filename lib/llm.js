"use strict";
/* LLM 分析（OpenAI 兼容 chat/completions）+ 无 LLM 时的启发式草案 */

function heuristicDraft(text, meta, me) {
  const t = text || "";
  const subject = (meta && meta.subject) || "";
  const urgent = /(紧急|急|立即|马上|今晚|今天下班|下班前|asap|红线|越快越好)/i.test(t);
  const high = /(本周|周五|deadline|限期|尽快|请于)/i.test(t);
  let dueDate = "";
  const iso = t.match(/\b(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})\b/);
  const cn = t.match(/(\d{1,2})月(\d{1,2})[日号]/);
  const shortDash = t.match(/\b(\d{1,2})-(\d{1,2})\b/);
  try {
    const year = meta && meta.date ? Number(meta.date.slice(0, 4)) : new Date().getFullYear();
    if (iso) dueDate = `${iso[1]}-${String(iso[2]).padStart(2, "0")}-${String(iso[3]).padStart(2, "0")}`;
    else if (cn) dueDate = `${year}-${String(cn[1]).padStart(2, "0")}-${String(cn[2]).padStart(2, "0")}`;
    else if (shortDash) dueDate = `${year}-${String(shortDash[1]).padStart(2, "0")}-${String(shortDash[2]).padStart(2, "0")}`;
    else {
      // 相对日期推算：「周五前」「本周三前」等，以邮件日期为基准
      const wdMap = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 0, 天: 0 };
      const wm = t.match(/(?:周|星期)([一二三四五六日天])前/);
      if (wm) {
        const base = meta && meta.date ? new Date(meta.date + "T00:00:00") : new Date();
        const diff = (wdMap[wm[1]] - base.getDay() + 7) % 7 || 7;
        base.setDate(base.getDate() + diff);
        dueDate = base.toISOString().slice(0, 10);
      }
    }
  } catch {}
  const firstLine = deriveNameFromText(t, subject || "未命名任务");
  return {
    kind: "single",
    fields: {
      name: (subject || firstLine).slice(0, 40),
      category: "",
      detail: t.slice(0, 300),
      dueDate,
      executor: (me && me.name) || "我",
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

/* 从正文提取截止日期（LLM 漏提取时的兜底）：优先「截止/请于/前」附近的日期 */
function extractDueFromText(text, refDate) {
  const t = String(text || "");
  if (!t) return "";
  const dateRe = /(?:20\d{2})[-/.年]\s*\d{1,2}[-/.月]\s*\d{1,2}[日号]?|\d{1,2}月\d{1,2}[日号]|\b\d{1,2}-\d{1,2}\b/g;
  const kwIdx = Math.max(t.indexOf("截止"), t.indexOf("请于"), t.indexOf("之前"), t.indexOf("前完成"), t.indexOf("前提交"));
  let best = null, m;
  while ((m = dateRe.exec(t))) {
    const score = kwIdx >= 0 && m.index >= kwIdx && m.index - kwIdx < 15 ? 2 : 1;
    if (!best || score > best.score) best = { v: m[0], score };
  }
  return best ? normDate(best.v, refDate) : "";
}

function clampInt(v, lo, hi) {
  const n = Number(v);
  if (Number.isNaN(n)) return null;
  return Math.max(lo, Math.min(hi, Math.round(n)));
}
/* 从正文推导任务名：跳过问候语行（你好/Hi/称呼冒号等），取首个实质内容行 */
function deriveNameFromText(text, fallback) {
  const lines = String(text || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const greetRe = /^(?:hi|hello|dear|hey|各位|all)[，,：:、\s]*/i;
  const nameRe = /^[\u4e00-\u9fa5A-Za-z0-9·\s]{1,12}[：:,，]\s*[^：:]*/;
  for (const line of lines) {
    if (greetRe.test(line) && line.length < 30) continue;                    // 纯问候行
    if (/^(\S{1,12})[：:]\s*$/.test(line)) continue;                         // "兰健，你好："整行仅为称呼问候
    if (/^(时间|日期|地点|主持|记录|参会|收件人|发件人|主题|抄送)[:：]/.test(line)) continue; // 邮件头信息行
    let cand = line.replace(greetRe, "").replace(/^【[^】]*】\s*/, "").trim();
    cand = cand.split(/[。；;]/)[0].trim();
    cand = cand.replace(/[：:，,]\s*$/, "").trim(); // 去尾部的冒号/逗号
    if (cand.length < 4) continue;
    return cand.slice(0, 40);
  }
  return fallback || "";
}

/* 标题归一化（子任务去重/同名过滤用） */
function normText(s) {
  return String(s || "").replace(/[\s，。、；：,.:;()（）\-—_·「」『』]/g, "").toLowerCase();
}

/* 日期规范化：接受 YYYY-MM-DD / YYYY/MM/DD / MM-DD / MM月DD日，补全年份；
   并校正 LLM 的年份幻觉（如把今年写成去年），跨年截止自动 +1 年 */
function normDate(v, refDate) {  const s = String(v || "").trim();
  if (!s) return "";
  const refYear = refDate && /^\d{4}/.test(refDate) ? Number(refDate.slice(0, 4)) : new Date().getFullYear();
  let y = null, mm = null, dd = null, explicitYear = false;
  let m = s.match(/\b(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})\b/);
  if (m) { y = Number(m[1]); mm = m[2]; dd = m[3]; explicitYear = true; }
  if (!y) { m = s.match(/\b(\d{1,2})[-/.](\d{1,2})\b/); if (m) { mm = m[1]; dd = m[2]; } }
  if (!y) { m = s.match(/(\d{1,2})月(\d{1,2})[日号]/); if (m) { mm = m[1]; dd = m[2]; } }
  if (!mm || !dd) return "";
  if (!explicitYear) y = refYear;
  else if (Math.abs(y - refYear) <= 1 && y !== refYear) y = refYear; // 年份幻觉校正
  let date = `${y}-${String(mm).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;
  if (refDate && date < refDate) date = `${Number(refDate.slice(0, 4)) + 1}-${String(mm).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;
  return date;
}
function sanitize(d, meta) {
  const f = d.fields || d;
  const nameN = normText(f.name);
  const out = {
    name: String(f.name || "").slice(0, 60),
    category: String(f.category || "").slice(0, 20),
    detail: String(f.detail || "").slice(0, 2000),
    startDate: normDate(f.startDate, meta && meta.date),
    dueDate: normDate(f.dueDate, meta && meta.date),
    executor: String(f.executor || "我").slice(0, 20),
    proposer: String(f.proposer || "").slice(0, 30),
    proposerEmail: String(f.proposerEmail || "").slice(0, 80),
    priority: ["紧急", "高", "中", "低"].includes(f.priority) ? f.priority : "中",
    term: f.term === "长期" ? "长期" : "短期",
    followupSummary: String(f.followupSummary || "").slice(0, 200),
    progressTo: f.progressTo == null ? null : clampInt(f.progressTo, 0, 100),
    subjectPatterns: (Array.isArray(f.subjectPatterns) ? f.subjectPatterns : [])
      .map((x) => String(x || "").trim().slice(0, 20))
      .filter((x) => x.length >= 2)
      .filter((x, i, arr) => arr.findIndex((y) => y.toLowerCase() === x.toLowerCase()) === i)
      .slice(0, 8),
    subtasks: (Array.isArray(f.subtasks) ? f.subtasks : [])
      .filter((s) => s && String(s.title || s.name || "").trim())
      .slice(0, 10)
      .map((s) => ({ title: String(s.title || s.name).trim().slice(0, 60), eta: normDate(s.eta || s.dueDate, meta && meta.date) }))
      .filter((st) => {
        // 弱模型防护：丢弃与任务名同义/互相重复/空泛无交付物的子任务
        const tN = normText(st.title);
        if (nameN && (tN === nameN || (tN.includes(nameN) || nameN.includes(tN)))) return false;
        if (/^[跟进推进落实执行处理完成开展]+(相关|对应|该项)?(工作|任务|事宜|事项|内容|材料)$/.test(tN) && tN.length <= 10) return false;
        return true;
      })
      .filter((st, i, arr) => arr.findIndex((x) => normText(x.title) === normText(st.title)) === i),
    isNewTask: f.isNewTask !== false,
  };
  if (!out.name) throw new Error("LLM 结果缺少任务名称");
  return out;
}

/* 认证头：scheme = "bearer"（标准）/ "raw"（裸 token，公司网关常见）；key 已含 Bearer 则原样 */
function authHeaderFor(cfg, scheme) {
  const key = String((cfg && cfg.apiKey) || "").trim();
  if (!key) return {};
  if (scheme === "raw" || /^bearer /i.test(key)) return { Authorization: key };
  return { Authorization: `Bearer ${key}` };
}
/* 发起 chat 请求：authMode=auto 时先 Bearer，401/403 自动改原样重试 */
async function chatRequest(cfg, body) {
  const schemes = cfg.authMode === "raw" ? ["raw"]
    : cfg.authMode === "auto" ? ["bearer", "raw"]
    : ["bearer"];
  let res = null;
  for (let i = 0; i < schemes.length; i++) {
    res = await fetch(cfg.baseUrl.replace(/\/+$/, "") + "/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaderFor(cfg, schemes[i]) },
      body: JSON.stringify(body),
      signal: cfg._signal,
    });
    if ((res.status === 401 || res.status === 403) && i < schemes.length - 1) continue;
    return res;
  }
  return res;
}

async function analyze(cfg, { meta, text, me: meInfo }) {
  if (!cfg || !cfg.baseUrl || !cfg.model) return heuristicDraft(text, meta, meInfo);
  const me = meInfo || {};
  const meBlock = me.name ? [
    `系统使用者（"我"）：${me.name}`,
    me.aliases ? `我可能的称呼/别名：${me.aliases}` : "",
    me.superior ? `我的上级：${me.superior}` : "",
  ].filter(Boolean).join("\n") : "";
  const sys = [
    "你是公司邮件任务解析助手。分析输入内容（普通邮件或会议纪要），输出一个 JSON 对象。",
    "先判断内容类型：kind = \"meeting\"（内容是会议纪要/会议记录/含多个负责人待办项的清单）或 \"single\"（单一任务邮件或已知任务的跟进）。会议纪要的典型特征：出现议题/决议/Action Items/待办事项列表，且不同事项可能标注了不同负责人。",
    "",
    "kind=\"single\" 时，输出 fields 对象，必须包含以下全部字段：",
    "- name（必填）：任务名称，从主题或正文提炼，≤40字；",
    "- category：任务类别（如 会议纪要 / 安全测试 / 预算 / 合规培训…按内容归纳）；",
    "- detail：任务详情，用一两句话概括要做的事；",
    "- startDate / dueDate：YYYY-MM-DD；startDate 为任务开始（未提及则用邮件日期）；dueDate 为完成/反馈的截止期限——邮件中「X月X日前完成」「请于X月X日前反馈」「周五前」「月底前」等**明确期限表述必须解析**（相对日期请结合邮件日期推算出具体 YYYY-MM-DD，如邮件日期 12-04 写「周五前」→ 2026-12-05；推算不了则为空串）；",
    "- executor：跟进执行人的具体姓名（本人执行用其姓名，同事用同事姓名；无法判断为空串）；",
    "- priority（紧急/高/中/低）：结合催办措辞、截止时间临近程度判定；",
    "- term：预计数天~两周内完成为「短期」，跨度一个月以上或持续性质为「长期」；",
    "- proposer（提出方）与 proposerEmail：这封邮件是谁提出/安排的这个任务——默认取发件人；如果是转发/代提，填实际提出任务的人；proposer 只填人名（≤10字），邮箱放 proposerEmail；",
    "- 系统催办/提醒类邮件（如「提交截止日为12月4日，请尽快提交」）的截止日期就是 dueDate。示例：正文「11月月度汇报提交截止日为12月4日，请尽快提交」→ dueDate=当年-12-04，name=提交11月月度汇报；",
    "- subjectPatterns：2~6 个**主题关键词**（用于未来同类邮件匹配），从主题/正文提炼实体与专项名（如 超节点、智算、AI Infra、灾备演练、绩效系统），禁止泛词（会议/汇报/材料/工作/反馈/完成/提交）；",
    "- followupSummary：如果这封邮件是已知任务的跟进（催办/认可/更新进度），用一句话概括它带来的变化，否则概括任务来源；",
    "- progressTo：仅当邮件明确表达了进度或完成情况时给出 0-100 整数，否则为 null；",
    "- subtasks：子任务拆分必须克制——仅当邮件内容明确包含多个**独立可交付事项**、或明确分派给多人/多个阶段时才拆分，且每个子任务必须是邮件中实际可对应的具体事项（有独立交付物/独立期限）；邮件只描述一件事、或无法从正文找到明确的多个事项时，输出空数组 []。禁止编造邮件中不存在的事项；禁止生成周期性/日常性条目（如「每天…」「每日…」「持续…」）；**禁止把任务名称本身复述成子任务**；子任务标题必须具体到交付物，禁止输出「跟进」「推进」「完成相关工作」这类空泛条目。示例：邮件写明「三件事：1.整理纪要初稿 2.同步结论给测试团队 3.定稿并反馈」→ 输出这 3 个子任务；邮件只要求「把预算表格填完」→ 输出 []；",
    "- isNewTask：邮件像新任务时 true，像已知任务的跟随时 false。",
    "",
    "kind=\"meeting\" 时，输出 tasks 数组：从纪要中提取**所有待办项（Action Items）**，宁全勿漏，每项（除下述字段外也含 subjectPatterns 主题关键词 2~4 个）：",
    "- name（必填）：待办事项名称；detail：补充说明；",
    "- dueDate：YYYY-MM-DD（纪要中给出的期限，无则为空串）；",
    "- owner：纪要中标注的负责人原文（如「张三」「销售团队」「兰剑/李总」）；",
    "- relatedToMe：owner 是我或我的称呼 → \"direct\"；owner 是我的上级 → \"via_superior\"（上级被指派的事项通常需要我执行或跟进，同样要输出）；其他人员/团队 → \"none\"；",
    "- priority（紧急/高/中/低）；category 默认「会议纪要」。",
    "另外输出顶层字段 proposer：会议的发起人/主持人（纪要中有则填人名，无则空串）。",
    "",
    meBlock ? "身份信息：\n" + meBlock : "",
    "只输出这一个 JSON 对象，不要输出任何其他文字、解释或代码块标记。",
  ].join("\n");
  const user = [
    meBlock ? meBlock + "\n" : "",
    meta ? `发件人: ${meta.from || ""} <${meta.fromEmail || ""}>\n日期: ${meta.date || ""}\n主题: ${meta.subject || ""}\n` : "",
    "邮件正文/内容:\n" + (text || "").slice(0, 6000),
  ].join("\n");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);
  cfg._signal = controller.signal;
  try {
    const res = await chatRequest(cfg, {
      model: cfg.model,
      messages: [{ role: "system", content: sys }, { role: "user", content: user }],
      temperature: 0.2,
      response_format: { type: "json_object" },
    });
    if (!res.ok) throw new Error(`LLM HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const data = await res.json();
    let content = (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || "";
    content = content.replace(/```(json)?/g, "").trim();
    const parsed = JSON.parse(content);
    if (!parsed.name && !Array.isArray(parsed.tasks)) {
      if (meta && meta.subject) parsed.name = String(meta.subject).slice(0, 40);
      if (!parsed.name) parsed.name = deriveNameFromText(text, "");  // 无主题时从正文推导
    }
    return finalizeResult(parsed, meta, meInfo, false, text);
  } catch (e) {
    console.warn("[llm] 解析失败降级:", String(e.message || e).slice(0, 200));
    const h = heuristicDraft(text, meta, meInfo);
    return { kind: "single", fields: h.fields, byHeuristic: true, error: String(e.message || e) };
  } finally {
    clearTimeout(timer);
  }
}

/* 结构化落库前整理：kind=single 单草案 / kind=meeting 多待办草案 */
function finalizeResult(parsed, meta, meInfo, byHeuristic, text) {
  const refDate = meta && meta.date;
  const isMeeting = parsed.kind === "meeting" || (Array.isArray(parsed.tasks) && parsed.tasks.some((t) => t && String(t.name || "").trim()));
  if (isMeeting) {
    const tasks = (Array.isArray(parsed.tasks) ? parsed.tasks : [])
      .filter((t) => t && String(t.name || "").trim())
      .slice(0, 20)
      .map((t) => {
        const owner = String(t.owner || "").trim();
        let rel = t.relatedToMe;
        if (!["direct", "via_superior", "none"].includes(rel)) {
          const me = meInfo || {};
          if (me.name && owner.includes(me.name)) rel = "direct";
          else if (me.aliases && String(me.aliases).split(/[,，、\s]+/).filter(Boolean).some((a) => owner.includes(a))) rel = "direct";
          else if (me.superior && owner.includes(me.superior)) rel = "via_superior";
          else rel = "none";
        }
        return {
          name: String(t.name).trim().slice(0, 60),
          detail: String(t.detail || "").slice(0, 500),
          dueDate: normDate(t.dueDate, refDate),
          owner: owner.slice(0, 30),
          relatedToMe: rel,
          priority: ["紧急", "高", "中", "低"].includes(t.priority) ? t.priority : "中",
          category: String(t.category || "会议纪要").slice(0, 20),
        };
      });
    if (!tasks.length) {
      // 声称是会议但没提取到待办：退回单任务路径
      const f = sanitize(parsed, meta);
      if (!f.dueDate) f.dueDate = extractDueFromText(text, refDate);
      return { kind: "single", fields: f, byHeuristic };
    }
    return { kind: "meeting", tasks, proposer: String(parsed.proposer || "").slice(0, 30), byHeuristic: !!byHeuristic };
  }
  const fields = parsed.fields ? finalizeSingle(parsed.fields, meta, text) : finalizeSingle(parsed, meta, text);
  return { kind: "single", fields, byHeuristic: !!byHeuristic };
}
function finalizeSingle(f, meta, text) {
  f = f || {};
  if (!f.name && meta && meta.subject) f.name = String(meta.subject).slice(0, 40); // 兜底：缺 name 用主题
  if (!f.name) f.name = deriveNameFromText(text, "");                              // 无主题时从正文推导
  if (f.proposerEmail && String(f.proposer || "").includes(f.proposerEmail)) {
    f.proposer = String(f.proposer).replace(f.proposerEmail, "").replace(/[<>\s]+/g, " ").trim();
  }
  if (!f.proposerEmail && /[\w.+-]+@[\w.-]+/.test(String(f.proposer || ""))) {
    const m = String(f.proposer).match(/[\w.+-]+@[\w.-]+/);
    f.proposerEmail = m[0];
    f.proposer = String(f.proposer).replace(m[0], "").replace(/[<>\s]+/g, " ").trim();
  }
  const out = sanitize({ fields: f }, meta);
  if (!out.dueDate) out.dueDate = extractDueFromText(text, meta && meta.date); // LLM 漏提取时兜底
  return out;
}

/* LLM 连通性测试：用最小请求验证配置可用性 */
async function testLlm(cfg) {
  if (!cfg || !cfg.baseUrl || !cfg.model) return { ok: false, error: "请先填写 Base URL 和模型" };
  const start = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  cfg._signal = controller.signal;
  try {
    const res = await chatRequest(cfg, {
      model: cfg.model,
      messages: [{ role: "user", content: '回复一个JSON对象：{"ok":true}' }],
      max_tokens: 20,
      temperature: 0,
    });
    if (!res.ok) {
      const body = await res.text();
      return { ok: false, error: `HTTP ${res.status}：${body.slice(0, 160)}` };
    }
    const data = await res.json();
    const latencyMs = Date.now() - start;
    const choice = data.choices && data.choices[0];
    if (!choice) {
      return { ok: false, error: "响应无 choices：" + JSON.stringify(data).slice(0, 120) };
    }
    return { ok: true, latencyMs, model: cfg.model };
  } catch (e) {
    return { ok: false, error: String(e.message || e).replace("The operation was aborted", "连接超时(30s)") };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { analyze, heuristicDraft, sanitize, testLlm, finalizeResult, deriveNameFromText, extractDueFromText };
