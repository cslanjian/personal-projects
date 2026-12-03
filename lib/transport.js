"use strict";
/* 传输适配层：padb-tools CLI（神兵文档）/ 本地目录（模拟，降级用） */
const { execFile } = require("child_process");

function runCmd(tool, args, timeoutMs = 180000) {
  return new Promise((resolve) => {
    execFile(tool, args, { timeout: timeoutMs, maxBuffer: 20 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout || ""), stderr: String(stderr || ""), code: err ? (err.code || 1) : 0 });
    });
  });
}

/* 从 create-doc 输出中提取文档 ID（取输出中最后一个 ≥6 位数字） */
function parseDocId(text) {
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

module.exports = { runCmd, parseDocId, extractJsonText };
