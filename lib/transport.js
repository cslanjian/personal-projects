"use strict";
/* 传输适配层：padb-tools CLI（神兵文档）/ 本地目录（模拟，降级用） */
const { execFile } = require("child_process");
const fs = require("fs");

function runCmd(tool, args, timeoutMs = 180000) {
  // 工具若是 .js 脚本（如 npm 全局包的 index.js），统一用 node 调起，不依赖执行位与 shebang
  const isJs = /\.js$/.test(tool);
  const file = isJs ? "node" : tool;
  const argv = isJs ? [tool, ...args] : args;
  return new Promise((resolve) => {
    execFile(file, argv, { timeout: timeoutMs, maxBuffer: 20 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout || ""), stderr: String(stderr || ""), code: err ? (err.code || 1) : 0 });
    });
  });
}

/* padb get-doc 输出 → 提取 JSON 文本（策略链：围栏/pre → 实体解码 → base64 → 花括号截取 → 全角标点修正） */
function decodeEntities(t) {
  return String(t || "")
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}
function extractJsonFromPadbOutput(text) {
  let t = String(text || "");
  // 去掉 CLI 状态行
  t = t.split("\n").filter((l) => !/^(获取页面内容|知识库ID|父页面ID|当前页面的格式|正在|保存文档|文档保存结果|文档创建成功|搜索文档|检测到|⚠|原文档为空)/.test(l.trim())).join("\n");
  const tryParse = (cand) => {
    try {
      const v = JSON.parse(cand);
      return v;
    } catch { return null; }
  };
  // a) markdown 围栏
  let m = t.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (m) {
    let inner = decodeEntities(m[1]).trim();
    const v = tryParse(inner);
    if (v) return { text: inner, value: v, via: "fence" };
  }
  // b) <pre> 包裹（可能 base64）
  m = t.match(/<pre>([\s\S]*?)<\/pre>/i);
  if (m) {
    let inner = decodeEntities(m[1]).trim();
    if (/^[A-Za-z0-9+/=\s]+$/.test(inner) && inner.replace(/\s/g, "").length % 4 === 0) {
      try {
        const dec = Buffer.from(inner.replace(/\s/g, ""), "base64").toString("utf8");
        const v = tryParse(dec);
        if (v) return { text: dec, value: v, via: "base64" };
      } catch {}
    }
    const v = tryParse(inner);
    if (v) return { text: inner, value: v, via: "pre" };
  }
  // c) 全文首个 { 到最后一个 }
  const i = t.indexOf("{"), j = t.lastIndexOf("}");
  if (i >= 0 && j > i) {
    let cand = t.slice(i, j + 1);
    let v = tryParse(cand);
    if (v) return { text: cand, value: v, via: "braces" };
    // 全角结构符修正（仅冒号/逗号/大括号）
    const fixed = cand
      .replace(/\uFF5B/g, "{").replace(/\uFF5D/g, "}")
      .replace(/\uFF1A/g, ":").replace(/\uFF0C/g, ",")
      .replace(/\u201C|\u201D/g, '"');
    v = tryParse(fixed);
    if (v) return { text: fixed, value: v, via: "fullwidth-fix" };
  }
  return null;
}

/* padb get-doc：--format content（原文）+ -o 输出到文件（绕开 stdout 状态噪音），兼容缺省时回退 stdout */
async function padbGetDocRaw(t, docId) {
  const outFile = "/tmp/padb-getdoc-out.txt";
  const r = await runCmd(t.tool, ["wizard-doc", "get-doc", docId, "--format", "content", "-o", outFile]);
  let text = "";
  try { text = fs.readFileSync(outFile, "utf8"); } catch { text = r.stdout || ""; }
  if (!text && !r.ok) {
    const detail = ((r.stderr || "") + "\n" + (r.stdout || "")).trim().slice(0, 400) || "无输出（可能超时）";
    return { ok: false, error: "get-doc 失败: " + detail };
  }
  return { ok: true, text };
}

/* 从 create-doc 输出中提取文档 ID（优先 ID:xxxx 模式，兜底最后一个 ≥6 位数字） */
function parseDocId(text) {
  const m = String(text || "").match(/ID[：:=\\s]*(\d{6,})/);
  if (m) return m[1];
  const nums = String(text || "").match(/\d{6,}/g);
  return nums ? nums[nums.length - 1] : null;
}

/* 剥离 markdown 代码围栏，尽量取出 JSON 文本 */
function extractJsonText(text) {
  const t = String(text || "").trim();
  try {
    JSON.parse(t);
    return t; // 本身就是纯 JSON
  } catch {}
  const m = t.match(/```(?:json)?\s*([\s\S]*?)```/);
  return m ? m[1].trim() : t;
}


/* 保存内容封装：fence（默认，网页可读）/ base64（最稳）/ plain */
function wrapForSave(jsonText, encoding) {
  const enc = encoding || "fence";
  if (enc === "base64") return "<pre>" + Buffer.from(jsonText, "utf8").toString("base64") + "</pre>";
  if (enc === "plain") return jsonText;
  return "```json\n" + jsonText + "\n```";
}

module.exports = { runCmd, parseDocId, extractJsonText, extractJsonFromPadbOutput, wrapForSave, decodeEntities, padbGetDocRaw };
