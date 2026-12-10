/* 个人任务管理（公司版）前端 */
const APP_VERSION = "v2026-12-07.3";
window.APP_VERSION = APP_VERSION;
console.log("[任务管理] 前端版本:", APP_VERSION);
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const uidc = () => "c" + Math.random().toString(36).slice(2, 9);
const today = () => new Date().toISOString().slice(0, 10);

let STORE = { tasks: [] };
let SYNC = {};
let authState = { loginRequired: false, loggedIn: false };
let openId = null;
let saveTimer = null;
let lastIngestMeta = null;

/* ---------- 基础 ---------- */
function fmt(d) { return d ? d.slice(0, 10) : "未定"; }
function daysLeft(d) {
  if (!d) return null;
  return Math.round((new Date(d + "T00:00:00") - new Date(today() + "T00:00:00")) / 864e5);
}
function dueHtml(p) {
  const left = daysLeft(p.dueDate);
  if (p.status === "已完成") return { text: "已完成", cls: "" };
  if (!left) return { text: "截止未定", cls: "" };
  if (left < 0) return { text: `逾期 ${-left} 天`, cls: "due-over" };
  if (left <= 7) return { text: `剩 ${left} 天`, cls: "due-soon" };
  return { text: `剩 ${left} 天`, cls: "" };
}
function prioCls(p) { return p.priority === "紧急" || p.priority === "高" ? "p-hi" : p.priority === "中" ? "p-mid" : "p-low"; }

/* 右上角可见提示（错误红色），用于在弹窗不可见时也不吞错 */
function toast(msg, isErr) {
  const el = $("save-state");
  el.textContent = msg;
  el.style.color = isErr ? "var(--danger)" : "";
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { el.textContent = ""; el.style.color = ""; }, 6000);
}
/* 网页内置确认框（替代原生 confirm）：Promise 化，Esc/背景点击=取消 */
function uiConfirm(opts) {
  return new Promise((resolve) => {
    const ov = $("app-confirm");
    $("app-confirm-title").innerHTML =
      (opts && opts.icon === "warning"
        ? '<svg class="ti" viewBox="0 0 24 24" fill="none" stroke="#e5484d" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.3 3.9L1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>'
        : opts && opts.icon === "sync"
          ? '<svg class="ti" viewBox="0 0 24 24" fill="none" stroke="#4f6ef7" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>'
          : "") + esc((opts && opts.title) || "确认操作");
    const txt = $("app-confirm-text");
    if (opts && opts.html) txt.innerHTML = opts.html;
    else txt.textContent = (opts && opts.text) || "";
    const ok = $("app-confirm-ok");
    ok.textContent = (opts && opts.okText) || "确定";
    ok.className = opts && opts.danger ? "btn danger-solid" : "btn primary";
    ov.classList.remove("hidden");
    const done = (v) => {
      ov.classList.add("hidden");
      ok.removeEventListener("click", onOk);
      $("app-confirm-cancel").removeEventListener("click", onCancel);
      ov.removeEventListener("mousedown", onBackdrop);
      document.removeEventListener("keydown", onKey);
      resolve(v);
    };
    const onOk = () => done(true);
    const onCancel = () => done(false);
    const onBackdrop = (e) => { if (e.target === ov) done(false); };
    const onKey = (e) => { if (e.key === "Escape") { e.stopPropagation(); done(false); } };
    ok.addEventListener("click", onOk);
    $("app-confirm-cancel").addEventListener("click", onCancel);
    ov.addEventListener("mousedown", onBackdrop);
    document.addEventListener("keydown", onKey, true); // 捕获阶段先于全局 Esc 处理
  });
}
function markSaved(msg) {
  toast(msg || "已保存 ✓", false);
}
async function api(path, method, body) {
  const res = await fetch(path, {
    method: method || "GET",
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401 && authState.loginRequired) { showLogin("会话过期，请重新登录"); throw new Error("unauthorized"); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

/* ---------- 视图：仪表盘 ---------- */
let filterPrio = "", filterPmo = "", filterStatus = "";
function renderDashboard() {
  const tasks = STORE.tasks || [];
  const doing = tasks.filter((t) => t.status === "进行中");
  const urgent = doing.filter((t) => t.priority === "紧急");
  const soon = doing.filter((t) => { const l = daysLeft(t.dueDate); return l !== null && l >= 0 && l <= 7; });
  const over = doing.filter((t) => { const l = daysLeft(t.dueDate); return l !== null && l < 0; });
  const done = tasks.filter((t) => t.status === "已完成");

  const pmos = [...new Set(tasks.map((t) => t.proposer).filter(Boolean))];
  $("main").innerHTML = `
    <div class="stats">
      <div class="stat accent"><div class="num">${doing.length}</div><div class="label">进行中</div></div>
      <div class="stat danger"><div class="num">${urgent.length}</div><div class="label">紧急</div></div>
      <div class="stat warn"><div class="num">${soon.length}</div><div class="label">7 天内截止</div></div>
      <div class="stat danger"><div class="num">${over.length}</div><div class="label">已逾期</div></div>
      <div class="stat ok"><div class="num">${done.length}</div><div class="label">已完成</div></div>
    </div>
    <div class="filters">
      <select id="fp-prio"><option value="">全部优先级</option>${["紧急","高","中","低"].map((p) => `<option ${filterPrio===p?"selected":""}>${p}</option>`).join("")}</select>
      <select id="fp-pmo"><option value="">全部提出方</option>${pmos.map((p) => `<option ${filterPmo===p?"selected":""}>${esc(p)}</option>`).join("")}</select>
      <select id="fp-status"><option value="">全部状态</option>${["进行中","已完成","搁置"].map((s) => `<option ${filterStatus===s?"selected":""}>${s}</option>`).join("")}</select>
      <span class="muted" style="margin-left:auto">同步：上次推送 ${fmt(SYNC.lastPushAt)} · 上次拉取 ${fmt(SYNC.lastPullAt)} · 待推送 ${SYNC.pendingOps} 条</span>
    </div>
    <div class="cards">` +
    tasks.filter((t) => (!filterPrio || t.priority === filterPrio) && (!filterPmo || t.proposer === filterPmo) && (!filterStatus || t.status === filterStatus))
      .map((t) => `
      <div class="card" data-id="${t.id}">
        <div class="card-top">
          <span class="card-name">${esc(t.name) || "未命名"}</span>
          <span class="prio ${prioCls(t)}">${esc(t.priority)}</span>
        </div>
        <div class="card-def">${esc(t.category || "—")} · ${esc(t.proposer ? "提出方 " + t.proposer : "提出方未定")}</div>
        ${(t.subjectPatterns || []).length ? `<div class="card-pats" title="主题关键词（用于邮件匹配）：${esc((t.subjectPatterns || []).join("，"))}">${(t.subjectPatterns || []).slice(0, 3).map((p) => `<span class="pat">${esc(p)}</span>`).join("")}${(t.subjectPatterns || []).length > 3 ? `<span class="pat more">+${(t.subjectPatterns || []).length - 3}</span>` : ""}</div>` : ""}
        <div class="progress-row"><div class="progress-track"><div class="progress-fill" style="width:${t.progress || 0}%"></div></div><span class="progress-num">${t.progress || 0}%</span></div>
        <div class="card-foot"><span class="due ${dueHtml(t).cls}">${esc(dueHtml(t).text)}</span><span>${esc(t.term)} · 子任务 ${(t.subtasks||[]).filter(s=>s.done).length}/${(t.subtasks||[]).length}</span></div>
      </div>`).join("") +
    `</div>` +
    (tasks.length ? "" : `<div class="empty-hint">还没有任务：点右上角「📥 任务导入」，粘贴邮件正文或选择 .eml 导出文件开始 ✨</div>`);

  $("fp-prio").onchange = (e) => { filterPrio = e.target.value; renderDashboard(); };
  $("fp-pmo").onchange = (e) => { filterPmo = e.target.value; renderDashboard(); };
  $("fp-status").onchange = (e) => { filterStatus = e.target.value; renderDashboard(); };
  document.querySelectorAll("#main .card").forEach((el) => el.addEventListener("click", () => openDetail(el.dataset.id)));
}

/* ---------- 抽屉：任务跟进项 ---------- */
function openDetail(id) {
  openId = id;
  $("overlay").classList.remove("hidden");
  $("drawer").classList.remove("hidden");
  renderDrawer();
}
function closeDetail() {
  openId = null;
  $("overlay").classList.add("hidden");
  $("drawer").classList.add("hidden");
  renderDashboard(); // 关闭抽屉后主界面立即反映最新数据
}
function findTask() { return (STORE.tasks || []).find((t) => t.id === openId); }

function renderDrawer() {
  const t = findTask();
  if (!t) return;
  const subs = t.subtasks || [];
  const fus = t.followups || [];
  $("drawer").innerHTML = `
    <div class="drawer-head">
      <h2>任务跟进项</h2>
      <button class="btn danger small" id="d-del">删除</button>
      <button class="btn small" id="d-close">关闭</button>
    </div>
    <div class="detail-top">
      <div class="d-title"><span class="prio ${prioCls(t)}">${esc(t.priority)}</span>${esc(t.name)}
        <span class="chip">${esc(t.category || "未分类")}</span><span class="chip">${esc(t.term)}</span><span class="chip">${esc(t.status)}</span>
      </div>
      <div class="prog-wrap"><div class="progress-track"><div class="progress-fill" style="width:${t.progress || 0}%"></div></div><div class="prog-num">${t.progress || 0}%</div></div>
    </div>
    <div class="kv">
      <div class="kv-row"><span class="k">任务详情</span><textarea id="e-detail" rows="3" style="min-height:52px">${esc(t.detail)}</textarea></div>
      <div class="kv-row"><span class="k">创建于</span><span class="muted">${esc((t.createdAt || "").slice(5, 16).replace("T", " "))}</span></div>
      <div class="kv-row"><span class="k">类别</span><input id="e-category" value="${esc(t.category)}" /></div>
      <div class="kv-row"><span class="k">开始时间</span><input type="date" id="e-start" value="${fmt(t.startDate)}" /></div>
      <div class="kv-row"><span class="k">截止完成</span><input type="date" id="e-due" value="${fmt(t.dueDate)}" /></div>
      <div class="kv-row"><span class="k">跟进执行人</span><input id="e-executor" value="${esc(t.executor)}" /></div>
      <div class="kv-row"><span class="k">提出方</span><div style="display:flex;gap:6px;flex:1"><input id="e-proposer" value="${esc(t.proposer)}" style="flex:1" /><input id="e-proposeremail" value="${esc(t.proposerEmail)}" placeholder="邮箱" style="width:170px;flex:none;border:1px solid var(--border);border-radius:7px;padding:4px 9px;font-size:12.5px;font-family:inherit" /></div></div>
      <div class="kv-row"><span class="k">优先级</span><select id="e-priority">${["紧急","高","中","低"].map((p) => `<option ${p === t.priority ? "selected" : ""}>${p}</option>`).join("")}</select></div>
      <div class="kv-row"><span class="k">主题关键词</span><input id="e-patterns" value="${esc((t.subjectPatterns || []).join("，"))}" placeholder="逗号分隔，用于邮件匹配，如：超节点，智算，灾备演练" /></div>
      <div class="kv-row"><span class="k">类型</span><select id="e-term">${["短期","长期"].map((p) => `<option ${p === t.term ? "selected" : ""}>${p}</option>`).join("")}</select></div>
      <div class="kv-row"><span class="k">状态</span><select id="e-status">${["进行中","已完成","搁置"].map((p) => `<option ${p === t.status ? "selected" : ""}>${p}</option>`).join("")}</select></div>
      <div class="kv-row"><span class="k">进度%</span><input type="number" id="e-progress" min="0" max="100" value="${t.progress || 0}" /></div>
    </div>

    <div class="section-title">子任务 <button class="btn small" id="sub-add">＋ 添加</button></div>
    ${subs.map((s) => `
      <div class="sub-row ${s.done ? "done" : ""}">
        <input type="checkbox" data-sid="${s.id}" ${s.done ? "checked" : ""} />
        <input type="text" class="t" value="${esc(s.title)}" data-sid="${s.id}" data-k="title" />
        <input type="date" value="${fmt(s.eta)}" data-sid="${s.id}" data-k="eta" />
        <button class="btn small" data-del-sub="${s.id}">✕</button>
      </div>`).join("") || '<div class="muted" style="margin-bottom:10px">暂无子任务</div>'}

    <div class="section-title">追加跟进（手动）</div>
    <div class="followup-form">
      <div class="row"><input type="text" id="fu-summary" placeholder="本次跟进说明，如：初稿已发 PMO" /></div>
      <div class="row">
        <label class="muted">进度→</label><input type="number" id="fu-progress" min="0" max="100" placeholder="${t.progress || 0}" />
        <select id="fu-subdone" style="border:1px solid var(--border);border-radius:8px;padding:6px 8px;font-family:inherit;font-size:12.5px;color:var(--dim)">
          <option value="">标记子任务完成…</option>${subs.filter((s) => !s.done).map((s) => `<option value="${s.id}">${esc(s.title)}</option>`).join("")}
        </select>
        <button class="btn primary small" id="fu-submit">记录</button>
      </div>
    </div>

    <div class="section-title">跟进时间线 <span class="muted">（邮件自动 + 手动）</span></div>
    <div class="timeline">
      ${fus.map((f, i) => `
        <div class="tl-item ${i === fus.length - 1 && f.source && f.source.kind === "email" && f.summary && f.summary.includes("任务创建") ? "origin" : ""}">
          <div class="tl-head"><b>${esc((f.ts || "").slice(5, 16).replace("T", " "))}</b>
            ${f.source && f.source.kind === "email" ? `· 邮件 · ${esc(f.source.from || f.source.subject || "")}` : f.source && f.source.kind === "agent" ? "· 云端Agent" + (f.source.subject ? " · " + esc(f.source.subject) : "") : "· 手动"}
          </div>
          <div class="tl-body">${esc(f.summary || "")}</div>
          ${f.progressFrom != null && f.progressTo != null && f.progressFrom !== f.progressTo ? `<span class="tl-delta">${f.progressFrom}% → ${f.progressTo}%</span>` : ""}
        </div>`).join("") || '<div class="muted">暂无跟进记录</div>'}
    </div>`;

  /* 字段编辑 → patch 指令 */
  const bind = (id, key, transform) =>
    $(id).addEventListener("change", async (e) => {
      const val = transform ? transform(e.target.value) : e.target.value;
      try { await api("/api/ops", "POST", { type: "patch", payload: { taskId: t.id, [key]: val } }); markSaved(); await refresh(); } catch (err) { markSaved(err.message); }
    });
  bind("e-detail", "detail"); bind("e-category", "category"); bind("e-start", "startDate");  bind("e-due", "dueDate"); bind("e-executor", "executor");
  bind("e-proposer", "proposer"); bind("e-proposeremail", "proposerEmail"); bind("e-priority", "priority");
  $("e-patterns").addEventListener("change", async (e) => {
    const patterns = e.target.value.split(/[,，、\s]+/).map((x) => x.trim()).filter(Boolean);
    try { await api("/api/ops", "POST", { type: "patch", payload: { taskId: t.id, subjectPatterns: patterns } }); markSaved(); await refresh(); } catch (err) { markSaved(err.message); }
  });
  bind("e-term", "term"); bind("e-status", "status");
  $("e-progress").addEventListener("change", async (e) => {
    try { await api("/api/ops", "POST", { type: "followup", payload: { taskId: t.id, summary: "手动调整进度", progressTo: Number(e.target.value) || 0 } }); markSaved(); await refresh(); } catch (err) { markSaved(err.message); }
  });

  $("sub-add").onclick = async () => {
    try { await api("/api/ops", "POST", { type: "patch", payload: { taskId: t.id, newSubtask: { title: "" } } }); markSaved(); await refresh(); } catch (err) { markSaved(err.message); }
  };
  $("drawer").querySelectorAll("[data-del-sub]").forEach((b) =>
    b.addEventListener("click", async () => {
      try { await api("/api/ops", "POST", { type: "patch", payload: { taskId: t.id, removeSubtaskId: b.dataset.delSub } }); markSaved(); await refresh(); } catch (err) { markSaved(err.message); }
    })
  );
  $("drawer").querySelectorAll('[data-k="title"]').forEach((inp) =>
    inp.addEventListener("change", async () => {
      try { await api("/api/ops", "POST", { type: "patch", payload: { taskId: t.id, subtask: { id: inp.dataset.sid, title: inp.value } } }); markSaved(); await refresh(); } catch (err) { markSaved(err.message); }
    })
  );
  $("drawer").querySelectorAll('[data-k="eta"]').forEach((inp) =>
    inp.addEventListener("change", async () => {
      try { await api("/api/ops", "POST", { type: "patch", payload: { taskId: t.id, subtask: { id: inp.dataset.sid, eta: inp.value } } }); markSaved(); await refresh(); } catch (err) { markSaved(err.message); }
    })
  );
  $("drawer").querySelectorAll('input[type=checkbox][data-sid]').forEach((c) =>
    c.addEventListener("change", async () => {
      try { await api("/api/ops", "POST", { type: "patch", payload: { taskId: t.id, subtask: { id: c.dataset.sid, done: c.checked } } }); markSaved(); await refresh(); } catch (err) { markSaved(err.message); }
    })
  );

  $("fu-submit").onclick = async () => {
    const summary = $("fu-summary").value.trim();
    const progressTo = $("fu-progress").value === "" ? null : Number($("fu-progress").value);
    const subdone = $("fu-subdone").value;
    if (!summary && progressTo == null && !subdone) return;
    try {
      await api("/api/ops", "POST", {
        type: "followup",
        payload: { taskId: t.id, summary: summary || "手动跟进", progressTo, subtaskDone: subdone ? [subdone] : [] },
      });
      markSaved("跟进已记录 ✓"); await refresh();
    } catch (err) { markSaved(err.message); }
  };

  $("d-close").onclick = closeDetail;
  $("d-del").onclick = async () => {
    const okDel = await uiConfirm({
      title: "删除任务",
      icon: "warning",
      text: `确定删除任务「${t.name}」？\n删除后本地与云端记录都会移除，不可恢复。`,
      okText: "删除",
      danger: true,
    });
    if (!okDel) return;
    try {
      await api("/api/ops", "POST", { type: "delete", payload: { taskId: t.id } });
      markSaved("已删除 ✓");
      closeDetail();
      await refresh();
    } catch (e) { markSaved(e.message); }
  };
}
$("overlay") && $("overlay").addEventListener("click", closeDetail);
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeDetail(); });

/* ---------- 投递邮件 ---------- */
let ingestPayload = null; // {meta, draft}
function openIngest() {
  $("ingest-msg").textContent = "";
  $("ingest-text").value = "";
  $("ingest-file").value = "";
  $("ingest-analyze").disabled = false;
  $("ingest-overlay").classList.remove("hidden");
}
async function doAnalyze(payload) {
  const msg = $("ingest-msg");
  msg.textContent = "AI 分析中…（最长约 60 秒）";
  $("ingest-analyze").disabled = true;
  $("analyzing-overlay").classList.remove("hidden"); // 全局等待界面（收件箱/任务导入两个入口共用）
  try {
    const r = await api("/api/ingest", "POST", payload);
    lastIngestMeta = r.meta;
    $("analyzing-overlay").classList.add("hidden");
    showConfirm(r);
    $("ingest-overlay").classList.add("hidden");
    return true;
  } catch (e) {
    $("analyzing-overlay").classList.add("hidden");
    msg.textContent = e.message;
    // 任务导入弹窗可能不可见（如收件箱入口），错误必须全局可见
    toast("分析失败：" + e.message, true);
    return false;
  } finally {
    $("ingest-analyze").disabled = false;
  }
}
function showConfirm(r) {
  const d = r.draft;
  lastIngestMeta = r.meta;
  $("confirm-meta").innerHTML =
    `来源：${esc((r.meta.from || "粘贴文本"))} ${esc(r.meta.subject ? "· " + r.meta.subject : "")} ${esc(r.meta.date || "")}` +
    (d.byHeuristic ? ` <span class="chip" style="color:var(--warn)">启发式（未配置 LLM）</span>` : "");
  $("confirm-msg").textContent = "";

  /* 会议纪要多待办模式 */
  if (d.kind === "meeting" && Array.isArray(d.tasks) && d.tasks.length) {
    $("single-fields").classList.add("hidden");
    $("meeting-area").classList.remove("hidden");
    const fromName = (r.meta.from || "").replace(/<.*>/, "").trim();
    $("m-proposer").value = fromName || d.proposer || "";
    renderMeetingDrafts(d.tasks);
  } else {
    $("meeting-area").classList.add("hidden");
    $("single-fields").classList.remove("hidden");
    const f = d.fields;
    const opts = [`<option value="">🆕 新建任务</option>`]
      .concat((STORE.tasks || []).filter((t) => t.status !== "已完成").map((t) => `<option value="${t.id}">追加跟进：${esc(t.name)}</option>`));
    $("f-match").innerHTML = opts.join("");
    $("f-name").value = f.name; $("f-category").value = f.category; $("f-detail").value = f.detail;
    $("f-start").value = f.startDate || today(); $("f-due").value = f.dueDate;
    $("f-executor").value = f.executor || "我"; $("f-proposer").value = f.proposer; $("f-proposeremail").value = f.proposerEmail;
    $("f-priority").value = f.priority; $("f-term").value = f.term;
    $("f-followup").value = f.followupSummary; $("f-progress").value = f.progressTo == null ? "" : f.progressTo;
    renderSubDraft(f.subtasks || []);
  }
  $("confirm-overlay").classList.remove("hidden");
}
function renderMeetingDrafts(tasks) {
  // 初始化勾选态：与我相关（direct/via_superior）默认勾选，之后由用户交互更新
  tasks.forEach((t) => { if (t.checked === undefined) t.checked = t.relatedToMe !== "none"; });
  const chipOf = (rel) => rel === "direct"
    ? '<span class="owner-chip oc-self">指派给我</span>'
    : rel === "via_superior"
      ? '<span class="owner-chip oc-sup">上级被指派</span>'
      : '<span class="owner-chip oc-other">他人负责</span>';
  $("meeting-list").innerHTML = tasks.map((t, i) => `
    <div class="draft-row">
      <input type="checkbox" data-i="${i}" class="draft-ck" ${t.relatedToMe !== "none" ? "checked" : ""} />
      <div class="d-main">
        <input type="text" data-i="${i}" data-k="name" value="${esc(t.name)}" placeholder="待办名称" />
        <div class="draft-meta">
          ${chipOf(t.relatedToMe)}
          <span>负责人</span><input type="text" data-i="${i}" data-k="owner" value="${esc(t.owner)}" style="width:90px" />
          <span>截止</span><input type="date" data-i="${i}" data-k="dueDate" value="${fmt(t.dueDate)}" />
          <select data-i="${i}" data-k="priority">${["紧急","高","中","低"].map((p) => `<option ${p === t.priority ? "selected" : ""}>${p}</option>`).join("")}</select>
        </div>
      </div>
      <button class="btn small" data-rm="${i}">✕</button>
    </div>`).join("") || '<div class="muted">未能从纪要中提取到待办项，可切换为普通文本手动整理</div>';
  $("meeting-list")._tasks = tasks;
  $("meeting-list").querySelectorAll("input[data-k], select[data-k]").forEach((inp) =>
    inp.addEventListener("change", () => { tasks[Number(inp.dataset.i)][inp.dataset.k] = inp.value; })
  );
  $("meeting-list").querySelectorAll(".draft-ck").forEach((ck) =>
    ck.addEventListener("change", () => { tasks[Number(ck.dataset.i)].checked = ck.checked; })
  );
  $("meeting-list").querySelectorAll("[data-rm]").forEach((b) =>
    b.addEventListener("click", () => { tasks.splice(Number(b.dataset.rm), 1); renderMeetingDrafts(tasks); })
  );
}
function renderSubDraft(list) {
  $("f-subtasks").innerHTML = list.map((s, i) => `
    <div class="sub-row"><input type="text" data-i="${i}" data-k="title" value="${esc(s.title)}" placeholder="子任务" />
    <input type="date" data-i="${i}" data-k="eta" value="${fmt(s.eta)}" />
    <button class="btn small" data-rm="${i}">✕</button></div>`).join("") || '<span class="muted">无（可留空，入库后手动添加）</span>';
  $("f-subtasks").querySelectorAll("input[data-k]").forEach((inp) =>
    inp.addEventListener("change", () => { list[Number(inp.dataset.i)][inp.dataset.k] = inp.value; })
  );
  $("f-subtasks").querySelectorAll("[data-rm]").forEach((b) =>
    b.addEventListener("click", () => { list.splice(Number(b.dataset.rm), 1); renderSubDraft(list); })
  );
  $("f-subtasks")._list = list;
}
async function doConfirm() {
  /* 会议纪要批量模式 */
  if (!$("meeting-area").classList.contains("hidden")) {
    const tasks = ($("meeting-list")._tasks || []).filter((t) => t.checked && String(t.name || "").trim());
    if (!tasks.length) { $("confirm-msg").textContent = "请至少勾选一条待办，或填写名称"; return; }
    try {
      const r = await api("/api/ingest/confirm", "POST", {
        tasks,
        common: { category: $("m-category").value.trim(), proposer: $("m-proposer").value.trim() },
        meta: lastIngestMeta,
      });
      $("confirm-overlay").classList.add("hidden");
      markSaved(`已入库 ${r.imported} 条会议待办 ✓`);
      await refresh();
    } catch (e) { $("confirm-msg").textContent = e.message; }
    return;
  }
  /* 单任务模式 */
  const msg = $("confirm-msg");
  const draftSubs = $("f-subtasks")._list || [];
  const fields = {
    name: $("f-name").value.trim(), category: $("f-category").value.trim(), detail: $("f-detail").value.trim(),
    startDate: $("f-start").value, dueDate: $("f-due").value,
    executor: $("f-executor").value.trim() || "我", proposer: $("f-proposer").value.trim(), proposerEmail: $("f-proposeremail").value.trim(),
    priority: $("f-priority").value, term: $("f-term").value,
    followupSummary: $("f-followup").value.trim(),
    progressTo: $("f-progress").value === "" ? null : Number($("f-progress").value),
    subtasks: draftSubs.filter((s) => s.title && s.title.trim()),
  };
  if (!fields.name) { msg.textContent = "任务名称不能为空"; return; }
  try {
    const r = await api("/api/ingest/confirm", "POST", { matchTaskId: $("f-match").value || null, fields, meta: lastIngestMeta });
    $("confirm-overlay").classList.add("hidden");
    markSaved("任务已入库 ✓");
    await refresh();
    if (r.task) openDetail(r.task.id);
  } catch (e) { msg.textContent = e.message; }
}

/* ---------- 收件箱 ---------- */
async function refreshQueue() {
  try {
    const r = await api("/api/ingest/queue");
    $("queue-n").textContent = r.items.length;
    $("btn-queue").classList.toggle("hidden", r.items.length === 0);
    return r.items;
  } catch { return []; }
}
async function openQueue() {
  const items = await refreshQueue();
  $("queue-list").innerHTML = items.map((it) => `
    <div class="queue-item">
      <div class="qi-main">
        <div style="font-size:13px;font-weight:600">${esc(it.parsed.subject || "(无主题)")}</div>
        <div class="qi-sub">${esc(it.parsed.fromEmail || "")} · ${esc(it.parsed.date || "")} · ${esc(it.file)} · 正文 ${esc(String(it.parsed.text || "").length)} 字</div>
      </div>
      <button class="btn primary small" data-take="${it.id}">分析</button>
      <button class="btn small" data-ignore="${it.id}">忽略</button>
    </div>`).join("") || '<div class="muted">收件箱为空：从邮件客户端导出 .eml 到监听目录即可</div>';
  $("queue-overlay").classList.remove("hidden");
  $("queue-list").querySelectorAll("[data-take]").forEach((b) =>
    b.addEventListener("click", async () => {
      // 先隐藏队列窗口，让确认卡成为唯一焦点；失败再回队列
      $("queue-overlay").classList.add("hidden");
      b.disabled = true;
      const orig = b.textContent;
      b.textContent = "分析中…";
      try {
        const r = await api("/api/ingest/queue/take", "POST", { id: b.dataset.take });
        const parsed = r.item.parsed;
        if (!String(parsed.text || "").trim() && !String(parsed.subject || "").trim()) {
          toast("该邮件未解析出正文与主题，请改用「任务导入」手动粘贴内容", true);
          await api("/api/ingest/queue/restore", "POST", { item: r.item });
          $("queue-overlay").classList.remove("hidden");
          b.disabled = false; b.textContent = orig;
          return;
        }
        const ok = await doAnalyze({ text: parsed.text || parsed.subject || "", meta: parsed });
        if (ok) {
          // 分析成功：源 .eml 自动归档到监听目录下的「已处理」子目录
          try { await api("/api/ingest/source/move", "POST", { dir: r.item.dir, file: r.item.file }); } catch {}
        } else {
          // 分析失败：条目放回队列，可直接重试（错误已在右上角红字提示）
          try { await api("/api/ingest/queue/restore", "POST", { item: r.item }); } catch {}
          await refreshQueue();
          $("queue-overlay").classList.remove("hidden");
        }
      } catch (e) {
        toast("分析失败：" + e.message, true);
        await refreshQueue();
        $("queue-overlay").classList.remove("hidden");
      }
    })
  );
  $("queue-list").querySelectorAll("[data-ignore]").forEach((b) =>
    b.addEventListener("click", async () => {
      b.disabled = true;
      try {
        const it = items.find((x) => x.id === b.dataset.ignore);
        await api("/api/ingest/queue/ignore", "POST", { id: b.dataset.ignore });
        if (it) { try { await api("/api/ingest/source/move", "POST", { dir: it.dir, file: it.file }); } catch {} }
        await refreshQueue();
        if (Number($("queue-n").textContent) === 0) $("queue-overlay").classList.add("hidden");
        else await openQueue();
      } catch (e) { b.disabled = false; }
    })
  );
}

/* ---------- 设置 ---------- */
async function openSettings() {
  const c = await api("/api/config");
  $("s-llm-url").value = c.llm.baseUrl; $("s-llm-model").value = c.llm.model; $("s-llm-key").value = "";
  $("s-watch-dirs").value = (c.watchDirs || []).join("\n");
  if ($("s-me-name")) {
    $("s-me-name").value = (c.me && c.me.name) || "";
    $("s-me-alias").value = (c.me && c.me.aliases) || "";
    $("s-me-superior").value = (c.me && c.me.superior) || "";
  }
  $("s-out").value = c.sync.outDir; $("s-in").value = c.sync.inDir;
  if ($("s-transport")) {
    $("s-transport").value = c.sync.transport || "padb";
    $("s-padb-tool").value = (c.sync.padb && c.sync.padb.tool) || "";
    $("s-padb-project").value = (c.sync.padb && c.sync.padb.project) || "";
    $("s-padb-ops").value = (c.sync.padb && c.sync.padb.opsDocId) || "";
    $("s-padb-store").value = (c.sync.padb && c.sync.padb.storeDocId) || "";
  if ($("s-padb-archive")) $("s-padb-archive").value = (c.sync.padb && c.sync.padb.archiveDocId) || "";
  if ($("s-padb-encoding")) $("s-padb-encoding").value = (c.sync.padb && c.sync.padb.encoding) || "fence";
    toggleSyncPanes();
  }
  if ($("s-llm-authmode")) $("s-llm-authmode").value = (c.llm && c.llm.authMode) || "auto";
  if ($("s-autosync")) $("s-autosync").value = localStorage.getItem("wb-autosync") || "on";
  $("settings-msg").textContent = "";
  $("settings-overlay").classList.remove("hidden");
}
function toggleSyncPanes() {
  if (!$("s-transport")) return;
  const isPadb = $("s-transport").value === "padb";
  $("padb-pane").classList.toggle("hidden", !isPadb);
  $("folders-pane").classList.toggle("hidden", isPadb);
}
async function saveSettings() {
  try {
    const syncPatch = { outDir: $("s-out").value.trim(), inDir: $("s-in").value.trim() };
    if ($("s-transport")) {
      syncPatch.transport = $("s-transport").value;
      syncPatch.padb = {
        tool: $("s-padb-tool").value.trim(), project: $("s-padb-project").value.trim(),
        opsDocId: $("s-padb-ops").value.trim(), storeDocId: $("s-padb-store").value.trim(),
        archiveDocId: $("s-padb-archive").value.trim(),
        encoding: $("s-padb-encoding") ? $("s-padb-encoding").value : "fence",
      };
    }
    await api("/api/config", "PUT", {
      llm: { baseUrl: $("s-llm-url").value, model: $("s-llm-model").value, apiKey: $("s-llm-key").value },
      watchDirs: $("s-watch-dirs").value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
      me: {
        name: $("s-me-name").value.trim(), aliases: $("s-me-alias").value.trim(), superior: $("s-me-superior").value.trim(),
      },
      sync: syncPatch,
    });
    $("settings-overlay").classList.add("hidden");
    markSaved("设置已保存 ✓");
    await refresh();
  } catch (e) { $("settings-msg").textContent = e.message; }
}

/* ---------- 同步 ---------- */
async function doSync() {
  const okSync = await uiConfirm({
    title: "同步",
    icon: "sync",
    text: "将执行：\n① 推送本地指令包到 sync-out\n② 从 sync-in 拉取云端主库（旧数据自动备份）",
    okText: "开始同步",
  });
  if (!okSync) return;
  try {
    const p = await api("/api/sync/push", "POST");
    let pl = null;
    try { pl = await api("/api/sync/pull", "POST"); } catch (e) { pl = { error: e.message }; }
    const parts = [`推送 ${p.pushed || 0} 条指令`];
    if (pl && pl.ok) parts.push(`已采纳云端主库（${pl.tasks} 任务，备份 ${pl.backup}）`);
    if (pl && pl.error) parts.push(`拉取：${pl.error}`);
    markSaved(parts.join("；"));
    await refresh();
  } catch (e) { markSaved(e.message); }
}

/* ---------- 登录 ---------- */
function showLogin(err) {
  $("login-msg").textContent = err || "";
  $("login-overlay").classList.remove("hidden");
}
async function doLogin() {
  try {
    await api("/api/auth/login", "POST", { username: $("login-user").value.trim(), password: $("login-pass").value });
    authState.loggedIn = true;
    $("login-overlay").classList.add("hidden");
    await initApp();
  } catch (e) { showLogin(e.message); }
}
function renderUserArea() {
  const el = $("user-area");
  if (authState.loginRequired && authState.loggedIn) {
    el.innerHTML = `<button class="btn small" id="btn-logout">退出</button>`;
    $("btn-logout").onclick = async () => { await api("/api/auth/logout", "POST"); location.reload(); };
  } else el.innerHTML = "";
}

/* ---------- 启动 ---------- */
async function refresh() {
  const b = await api("/api/bootstrap");
  STORE = b.store; SYNC = b.sync;
  $("sync-chip").textContent = b.llmReady ? `LLM 已配置 · 待推送 ${b.sync.pendingOps} 条变更` : `LLM 未配置 · 待推送 ${b.sync.pendingOps} 条变更`;
  await refreshQueue();
  renderDashboard();
  if (openId) renderDrawer();
}
async function initApp() {
  renderUserArea();
  $("btn-ingest").onclick = openIngest;
  $("btn-settings").onclick = openSettings;
  $("btn-queue").onclick = openQueue;
  $("btn-sync").onclick = doSync;
  if ($("s-transport")) $("s-transport").onchange = toggleSyncPanes;
  if ($("s-llm-test")) $("s-llm-test").onclick = async () => {
    const el = $("s-llm-test-result");
    el.textContent = "测试中…（≤30 秒）";
    try {
      const r = await api("/api/llm/test", "POST", {
        llm: { baseUrl: $("s-llm-url").value, model: $("s-llm-model").value, apiKey: $("s-llm-key").value, authMode: $("s-llm-authmode") ? $("s-llm-authmode").value : "bearer" },
      });
      el.textContent = r.ok
        ? `✓ 连接正常 · 模型 ${r.model} · 延迟 ${r.latencyMs}ms`
        : `✗ ${r.error}`;
      el.style.color = r.ok ? "var(--ok)" : "var(--danger)";
    } catch (e) {
      el.textContent = "✗ " + e.message;
      el.style.color = "var(--danger)";
    }
  };
  if ($("settings-close")) $("settings-close").onclick = () => $("settings-overlay").classList.add("hidden");
  if ($("ingest-close")) $("ingest-close").onclick = () => $("ingest-overlay").classList.add("hidden");
  /* 所有弹窗：点击背景即关闭（登录弹窗除外，强制登录不许点掉） */
  document.querySelectorAll(".modal-overlay").forEach((ov) =>
    ov.addEventListener("mousedown", (e) => {
      if (e.target === ov && ov.id !== "login-overlay") ov.classList.add("hidden");
    })
  );
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    document.querySelectorAll(".modal-overlay:not(.hidden)").forEach((ov) => {
      if (ov.id !== "login-overlay") ov.classList.add("hidden");
    });
  });
  $("settings-save").onclick = saveSettings;
  $("queue-close").onclick = () => $("queue-overlay").classList.add("hidden");
  $("confirm-close").onclick = () => $("confirm-overlay").classList.add("hidden");
  $("confirm-submit").onclick = doConfirm;
  $("ingest-mode").onchange = (e) => {
    $("paste-pane").classList.toggle("hidden", e.target.value !== "paste");
    $("eml-pane").classList.toggle("hidden", e.target.value !== "eml");
  };
  $("ingest-analyze").onclick = () => {
    if ($("ingest-mode").value === "eml") {
      const f = $("ingest-file").files[0];
      if (!f) { $("ingest-msg").textContent = "请选择 .eml 文件"; return; }
      const r = new FileReader();
      r.onload = () => doAnalyze({ emlBase64: btoa(String.fromCharCode(...new Uint8Array(r.result))) });
      r.readAsArrayBuffer(f);
    } else {
      if (!$("ingest-text").value.trim()) { $("ingest-msg").textContent = "请粘贴邮件内容"; return; }
      doAnalyze({ text: $("ingest-text").value });
    }
  };
  /* .eml 拖拽 */
  const dz = $("drop-zone");
  ["dragover", "dragenter"].forEach((ev) => $("ingest-overlay").addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add("over"); }));
  ["dragleave", "drop"].forEach((ev) => $("ingest-overlay").addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove("over"); }));
  $("ingest-overlay").addEventListener("drop", (e) => {
    const f = e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) {
      $("ingest-mode").value = "eml"; $("ingest-mode").onchange({ target: { value: "eml" } });
      const dt = new DataTransfer(); dt.items.add(f); $("ingest-file").files = dt.files;
      $("ingest-msg").textContent = `已选择 ${f.name}，点「AI 分析」`;
    }
  });

  $("login-submit").onclick = doLogin;
  ["login-user", "login-pass"].forEach((id) => $(id).addEventListener("keydown", (e) => { if (e.key === "Enter") doLogin(); }));

  await refresh();
  setInterval(() => refreshQueue().catch(() => {}), 60000);
  // 自动同步：每 30 分钟 push+pull 一次；抽屉打开或有弹窗时跳过（不打断输入）
  setInterval(async () => {
    if ((localStorage.getItem("wb-autosync") || "on") === "off") return;
    if (openId !== null) return;
    if ([...document.querySelectorAll(".modal-overlay:not(.hidden)")].length) return;
    try {
      await api("/api/sync/push", "POST");
      await api("/api/sync/pull", "POST");
      await refresh();
    } catch (e) { console.warn("[autosync]", e.message); }
  }, 30 * 60 * 1000);
}

(async () => {
  try {
    const s = await api("/api/auth/status");
    authState = s;
  } catch {}
  if (authState.loginRequired && !authState.loggedIn) {
    $("login-user").value = "lanjian";
    showLogin();
    $("login-user").focus();
    $("login-submit").onclick = doLogin;
    ["login-user", "login-pass"].forEach((id) => $(id).addEventListener("keydown", (e) => { if (e.key === "Enter") doLogin(); }));
    return;
  }
  await initApp();
})();
